# Architecture

## Components

| Component | Runtime | Responsibility | Status |
|---|---|---|---|
| Ledger Worker | CF Worker | auth, validation, routing, public API | built (S08): `http/router` (v1 routes, request id, body cap, error map, request logs), `http/auth` (HMAC, admin bearer), `core/envelope`, per-entity rate limit, `/verify`, `/.well-known/ledger-keys.json`; deployed at `ledger.dhruvvakharwala.dev` through v1.0.0 (version `cd25427a`), torn down 2026-11-29 (redeploy: plan step 24) |
| LedgerDO | Durable Object (SQLite) | per-entity append, Merkle frontier, seal, witness | built: schema, append, appendBatch, receipts, inclusion + consistency proofs (S05), init + repo provisioning, alarm seal, getCheckpoint, status (S06); witness job, setWitnessEmail, resendWitness (S07); self-check + alerts in the alarm (S11); external witness cosign in the daily run (S14) |
| Artifacts repo | Cloudflare Artifacts | per-entity git history of entries + checkpoints | built: `entity-<id>` created by `init` with README, keys, signed checkpoint 0; one seal commit per alarm seal (S06) |
| Repo provisioning | ledger-worker `service/provision`, `adapters/artifacts-repo`, `core/repo-files` | create-or-open repo, initial commit, adopt a crash-left initial commit | built (S06) |
| Signing keys | ledger-worker `core/signing-keys`, `adapters/secrets-keys` | load `KEYS_JSON` + private JWKs, require signers = manifest active keys | built (S06) |
| Seal job | ledger-worker `service/seal`, `core/seal-state`, `LedgerDO.alarm` | schedule alarm, sign + save pending seal, push, record checkpoint + head | built (S06) |
| git push module | ledger-worker `core/git-*`, `core/receive-pack`, `adapters/artifacts-git`, `service/git-push`, `service/seal-push` | git objects, `buildCommit`, tree rewrite on written paths, pack, receive-pack push, report-status, HEAD-checked push with bounded retry, seal commit | built (S06): used by `init` and the seal alarm |
| Email witness | ledger-worker `service/witness`, `core/witness-email`, `core/witness-schedule`, Email Service | daily signed checkpoint to the witness inbox (only when newer than the last one sent), on-demand resend | built (S07) |
| Self-check | ledger-worker `service/self-check`, `LedgerDO.alarm` | daily: latest checkpoint vs repo HEAD, `checkpoints/latest`, active keys, stored leaves | built (S11) |
| Alerts | ledger-worker `core/alerts`, `service/alerts`, `LedgerDO.alarm`, Email Service | alert state from each alarm run; `alert_raised` / `alert_cleared` logs, email to `ALERT_EMAIL` on raise | built (S11) |
| Token service | ledger-worker `service/tokens`, `adapters/artifacts-repo` (`artifactsRepoTokens`) | auditor read tokens: issue (default 24 h, max 7 d), list, revoke; each issue/revoke recorded in the admin ledger | built (S08) |
| Admin ledger | LedgerDO instance `_admin` | token audit trail: `token_issued` / `token_revoked` entries, sealed to repo `entity-_admin`, witnessed at `ADMIN_WITNESS_EMAIL` | built (S08): `init` on every record, backend routes refuse the id |
| External witness client | ledger-worker `service/cosign`, `core/witness-protocol`, `adapters/http-witness`; crypto-ts/go `cosignature` | daily C2SP tlog-witness `add-checkpoint` per configured witness, verified Ed25519 (`0x04`) or ML-DSA-44 (`0x06`) cosignatures committed as `checkpoints/<size>.cosig` | built (S14); no operator configured yet, `EXTERNAL_WITNESSES` empty |
| crypto-ts | library | JCS canonical JSON, RFC 9162 Merkle tree + proofs + frontier, C2SP checkpoint + signed note (ML-DSA-65 + Ed25519), key IDs, `keys.json` manifest type + guard + active key, `dataHash` (hash_only digest), contract types `Receipt`, `InclusionProof`, `ConsistencyProof`, `InitResult` | built |
| crypto-go | library | `go/crypto`: byte-identical Go port of crypto-ts (same vectors), ML-DSA-65 via circl, `DataHash`, contract types `Receipt`, `InclusionProofJSON`, `InitResult` | built |
| SDKs (TS, Go) | library | app backend client: `packages/sdk-ts` (`LedgerClient`), `go/sdk` (`Client`); init, append, appendBatch, getCheckpoint (latest), getInclusionProof; HMAC signing, retries, `hash_only`; both reject 2xx bodies missing a required field | built (S09; Go field checks S10) |
| ledger-verify | Go CLI `go/cmd/ledger-verify` | clone (git CLI), check, compare, payloads, inclusion over an `fs.FS` checkout; human or `--json` report; exit 0/1/2 | built (S10); `.cosig` check + `--witness` (S14) |
| keygen | Node CLI | ML-DSA-65 + Ed25519 keys, JWK + vkey + keys.json, rotation | built |

## Layers

```
transport -> service -> core
                 \-> adapter interfaces <- adapters (Artifacts, Email, Secrets, Witness)
```

## Repo layout (per entity)

```
README.md
keys/ledger-mldsa65.pub
keys/ledger-ed25519.pub
keys/keys.json
entries/YYYY/MM/DD/<fromSeq>-<toSeq>.jsonl
checkpoints/<size>
checkpoints/<size>.cosig   (external witness lines, S14)
checkpoints/latest
```

## LedgerDO storage (per entity, SQLite)

| Table | Columns | Notes |
|---|---|---|
| entries | seq PK, event_id UNIQUE, leaf_hash BLOB, payload TEXT NULL, received_at, prev_size | append-only; payload NULL in `hash_only`; sealed iff seq < max checkpoint size |
| frontier | level PK, hash BLOB | one row per set bit of size; level = height of the perfect subtree |
| checkpoints | size PK, root BLOB, note, commit_sha, created_at | size 0 written by `init`, one row per seal (`created_at` = sealedAt); max size = sealed size, read for `prev_size` |
| meta | key PK, value | `entity_id` pinned on first append or `init`; `repo_name`, `witness_email` written by `init`; `head_sha`, `head_tree` by `init`, each seal and each cosign commit; `pending_seal` (JSON: from_seq, to_seq, root, note, sealed_at) while a seal is in flight; `pending_cosign` (JSON: size, at, file, witnesses) while a cosign commit is in flight; `cosigned_sizes` (JSON object: witness name -> latest size it cosigned); `witness_due_at` (unix ms of the next daily run, set with the first witness email, advanced each run); `last_witness_size`, `last_witness_at` (unix ms) after each successful send, cleared when the witness address changes; `self_check_due_at` (unix ms, set by the first alarm, advanced each run), `self_check_faults` (comma list, absent = clean); alert state: `seal_fail_streak`, `sign_failed` (`1`), `witness_failed` (`1`), `active_alerts` (comma list); absent = zero / false / none |

Schema created with `CREATE TABLE IF NOT EXISTS` in `blockConcurrencyWhile`; no migrations yet.

## Flows

### Write
App -> SDK: fill `entity_id`, `hash_only`? `data` -> `{ sha256: dataHash(data) }` -> sign `ts\nMETHOD\npath?query\nbody` (fresh ts per attempt) -> `X-Request-Id` (one per call) -> 429/5xx/network: retry same body, 3 attempts, jittered backoff -> Worker: request id (`X-Request-Id` or new UUID) -> route -> entity_id charset, not `_admin` -> body <= 1 MiB -> HMAC -> rate limit (per entity) -> envelope check -> LedgerDO.append -> canonical JSON -> leaf hash -> `transactionSync`: pin entity, dedupe `event_id`, seq = size, insert, frontier -> receipt -> JSON response; thrown `code` -> HTTP status

### Seal
append/appendBatch/init (repo recorded) -> alarm at now + `SEAL_INTERVAL_MS` (now if pending >= `MAX_BATCH`; earlier alarm kept) -> `alarm()` -> saved `pending_seal`? reuse : root from frontier -> checkpoint (size = tree size) -> sign ML-DSA-65 + Ed25519 -> save `pending_seal` -> JSONL from entry rows -> `pushSeal`: `entries/<UTC day of sealedAt>/<from>-<to>.jsonl` + `checkpoints/<size>` + `checkpoints/latest` -> `readTree` dirs on written paths from `head_tree` -> commit (time = sealedAt) -> per attempt: HEAD = ours ? done : HEAD != `head_sha` ? reject : receive-pack push (old oid = `head_sha`) -> `transactionSync`: checkpoint row, `head_sha`, `head_tree`, delete `pending_seal` -> reschedule for entries that arrived meanwhile; any failure -> `seal_fail`, alarm in 60 s

### Witness
`init`/`setWitnessEmail` -> `witness_due_at` = next `WITNESS_EMAIL_HOUR`:00 in `WITNESS_TZ` (if unset) -> alarm = min(seal, seal retry, `witness_due_at`) -> `alarm()`: seal job first -> witness job: now < due ? skip : due = next day -> latest checkpoint size > `last_witness_size` (or none sent) ? plain-text email (entity, size, root, signed note, verify steps, `VERIFY_URL`) via `EMAIL` : skip -> sent: `last_witness_size`, `last_witness_at` (only if the address did not change meanwhile); failed: `witness_fail`, next try at the next daily run
`resendWitness` -> latest checkpoint emailed now, records `last_witness_*`, errors thrown to the caller
External cosign (same daily run, after the email): no `EXTERNAL_WITNESSES`, no repo, `pending_seal` or `pending_cosign` ? skip -> latest checkpoint -> witnesses whose `cosigned_sizes` < its size -> per witness, in order: `cosignerFromVkey` -> `old` = cosigned size or 0 -> consistency proof `old`..size from stored leaves -> `POST <url>/add-checkpoint` -> 200: keep the line with the vkey's name + key id, `verifyNote` over checkpoint text + line, `cosign_ok` / 409 `text/x.tlog.size` (first try, size <= latest): retry from that size / else `cosign_fail` -> any new lines: read `checkpoints/<size>.cosig` at `head_sha`, merge (one line per witness, sorted) -> save `pending_cosign` (time fixed) -> push one commit (`cosign size=<n> witnesses=<...>`) -> `transactionSync`: `cosigned_sizes`, `head_sha`, `head_tree`, delete `pending_cosign` -> `cosig_pushed`; push failure -> `cosig_push_fail`, kept for the next alarm
Every alarm first pushes a leftover `pending_cosign` (same SHA, so a landed push is recognized), then seals; alarm also at now + 60 s while one is left

### Self-check and alerts
`alarm()`: pending cosign -> seal -> witness (email, cosign) -> self-check: no repo, pending seal or pending cosign ? skip : no `self_check_due_at` ? schedule now + `SELF_CHECK_INTERVAL_MS` : now < due ? skip : due = now + interval -> get repo -> HEAD, `checkpoints/latest` at HEAD, active verifiers, `merkleRoot(leafHashes(size))` -> faults -> `self_check_ok` / `self_check_fail` (thrown -> `check_error`) -> alerts: load meta state + outcome (seal: idle/sealed/sign_failed/push_failed, witness: idle/sent/failed, self-check faults or not run, backlog) -> `nextAlerts` -> `transactionSync` save changed keys -> raised: `alert_raised` each + one email to `ALERT_EMAIL` (fail -> `alert_email_fail`); cleared: `alert_cleared` -> reschedule = min(seal, seal retry, cosign push retry, `witness_due_at`, `self_check_due_at`)

### Audit
Admin -> `POST /v1/entities/:id/audit-token` (bearer) -> `entity-<id>` get (missing -> 404) -> createToken read, ttl -> `_admin`.init + append `token_issued` (fails -> token revoked, error returned) -> `{ remote, token, token_id, expires_at }` -> auditor `ledger-verify clone` (Bearer read token) -> `check [--witness <vkey>]` -> `compare --checkpoint <witness email>` -> intact or `first_bad_seq`
Revoke: Admin -> `DELETE .../audit-tokens/:token_id` -> revokeToken (unknown -> 404) -> `_admin` append `token_revoked`

Check: keys.json (or `--keys`) -> trusted verifiers -> `.pub` = active keys -> each `checkpoints/<size>`: note verifies with an ML-DSA-65 + an Ed25519 trusted key, size = name, origin = ledger's -> `latest` = largest -> `entries/**/<from>-<to>.jsonl` sorted by range -> replay in seq order, stop at the first gap / duplicate / bad line / `event` not hashing to `leaf_hash` -> latest size = entries replayed -> one frontier pass: root at every valid checkpoint size = signed root -> findings -> intact (0) / tampered (1)
Compare: held note (bare or inside email text) -> verify with the trusted keys (hybrid) -> same origin -> held size > replayed entries ? `held_beyond_repo` from the repo size : root of entries at held size = held root ? match : `held_mismatch` from the largest repo checkpoint the held note's keys signed whose root still matches
Payloads (hash_only): export line `{seq, event}` -> `data` -> `{sha256: DataHash(data)}` -> leaf = repo leaf at seq

### Tamper demo
`TestTamperDemo`: fresh `tamper-demo-<id>` -> 10 batches of 10, each sealed -> `witness:resend` (email = held note, size 100) -> audit token -> clone -> `compare` intact -> attacker: entry 42 gets new `data` + recomputed `leaf_hash`, checkpoints 50..100 + `latest` re-signed with an attacker hybrid key added to `keys/` -> `git reset --soft` before `seal 40-` -> one commit as the bot author -> `wrangler artifacts repos issue-token --scope write` -> `git push --force` (accepted) -> re-clone -> `check` intact (repo trusts the key it carries) -> `check --keys <well-known>`: `bad_checkpoint` 40..49 onward -> `compare --checkpoint <email>`: `held_mismatch` 40..99, first bad seq 40
LedgerDO after a force push (by design, not observed in S13): next seal -> foreign HEAD -> `git_push_rejected`, retried every 60 s -> `seal_failing`; next self-check -> `head_moved` + `latest_mismatch` -> `self_check_failed`

### Inclusion
App -> `GET /proof/inclusion?seq&size` + `GET /checkpoint?size` -> `ledger-verify inclusion --keys <keys.json>` -> note verifies (hybrid), seq/size/entity match -> RFC 9162 path to the signed root -> optional `--leaf-hash` = stored receipt

### Key generation
keygen -> fresh out dir -> `private-*.jwk` (0600) + `keys/*.pub` + `keys/keys.json` -> operator loads both JWKs + `keys.json` into Secrets Store

### Key rotation
keygen `--rotate old keys.json` -> new keypair + keys.json (old + new) + rotation.json (built) -> Secrets Store -> pubkey to repos -> dual-signed checkpoint -> new key only (planned: repo and LedgerDO side not built)

### Onboarding
App -> init -> LedgerDO.init -> validate entity_id + email -> pin entity -> recorded? update `witness_email`, return -> create-or-open `entity-<id>` -> HEAD empty: load keys, sign checkpoint 0, initial commit, push (old oid 0*40) / HEAD = our signed root commit: adopt -> `transactionSync`: meta + checkpoint 0 row + `witness_due_at` -> first witness email (checkpoint 0 or newer) at the next witness hour (SDK `init` -> `POST /init`)

## Capacity (measured)

`TestLoad` (`go/cmd/ledger-verify/integration_test.go`), prod, 2026-11-29, one client, 10 sequential batches per size, entity `load-s12`.

| Batch | Events/s | p50 request | Append to checkpoint |
|---|---|---|---|
| 1 | 5 | 188 ms | 7.1 s (waits `SEAL_INTERVAL_MS` 5 s) |
| 100 | 465 | 213 ms | 7.8 s (waits `SEAL_INTERVAL_MS` 5 s) |
| 500 (`MAX_BATCH`) | 1255 | 397 ms | 2.8 s (full batch seals at once) |

- Client round trip dominates: a 500-event batch adds ~210 ms over a single append.
- API ceiling per entity = rate limit (100 requests / 10 s) x `MAX_BATCH` = 5000 events/s.
- Server-side seal time = `seal_ok.duration_ms` in Workers Logs.

## Decisions

| Decision | Reason |
|---|---|
| Live tests (`TestRealRepo`, `TestLoad`, `TestTamperDemo`) behind Go build tag `integration`, run against a deployed Worker | default `go test` stays offline; real Artifacts is reachable only from a deployed Worker, and clone refuses the local simulator's http remote |
| Tamper demo is a live Go test, not a script or binary | reuses the SDK, `liveLedger` and the `attacker.forge` that `TestForcePush` runs on the vector; narrated with `t.Log` |
| Tamper demo uses a fresh entity per run | after the force push the entity's HEAD is foreign, so it can never seal again |
| Artifacts history is mutable by any account-level write token (force push accepted on prod) | integrity rests on signed checkpoints, pinned keys and witness copies, never on git history |
| Tamper location = one seal: `first_bad_seq` is the start of the first re-signed seal, not the edited entry | one held root cannot name a leaf; the last checkpoint still signed by trusted keys bounds it, so more seals = tighter range |
| Load measured through the public API with the Go SDK, not DO RPC in workerd | numbers include auth, rate limit, real Artifacts push; what a client actually gets |
| SHA-256 Merkle root, not git SHA-1, is the integrity proof | git is transport + UX only |
| Sign per checkpoint, not per entry | ML-DSA-65 sig ~3.3 KB |
| Hybrid ML-DSA-65 + Ed25519 | PQ safety + classical fallback |
| C2SP checkpoint/signed-note format | interop with existing witnesses and tooling |
| One DO + one repo per entity | isolation, scale, per-entity access tokens |
| Outbound IO only in alarm | append latency independent of git/email |
| `hash_only` payload mode | payload residency stays with the app |
| ML-DSA-65 signed-note type `0xff \|\| "ML-DSA-65"` | C2SP assigns no byte; spec rule for unassigned types; same-name collision implies same scheme |
| keygen runs on Node 24, zero deps | Web Crypto ML-DSA-65 + type stripping, no build step |
| keygen refuses an existing out dir | private keys can never be overwritten |
| Merkle hashing via `node:crypto` `createHash` (sync), not Web Crypto | LedgerDO hashes inside `transactionSync`, which cannot await; signing stays on Web Crypto |
| Frontier = compact range, one node per set bit of size | O(log n) append + root; node count checked against size on every use |
| Proofs rebuilt from leaf hashes, O(n) per proof | simplest; store subtree hashes in LedgerDO if proofs get hot |
| `verifyNote` rejects the note on any bad known-key signature, skips unknown keys | x/mod/sumdb/note semantics; a valid Ed25519 line cannot mask a forged ML-DSA one |
| Strict base64 everywhere (decode + re-encode must match) | one encoding per value; no malleable checkpoints or notes |
| Sizes and seq are JS numbers, safe-integer checked | 2^53 cap per entity; bigint only if ever needed |
| JCS key order = UTF-16 code units | RFC 8785; Go port must not sort by UTF-8 bytes |
| Go `CanonicalJSON` takes JSON text, not a Go value | `encoding/json` maps lone surrogates and invalid UTF-8 to U+FFFD; callers with a value `json.Marshal` first |
| Go JCS numbers: ES Number::toString over `strconv` shortest digits | matched Node `JSON.stringify` on 201,863 random doubles (2026-11-29) |
| Go signed note hand-ported, not `x/mod/sumdb/note` | x/mod drops duplicate signatures (vector expects malformed) and decodes base64 loosely |
| Go ML-DSA-65 via circl, swap to stdlib `crypto/mldsa` when public | Go 1.26 has only an internal package; Go-signed notes verify in crypto-ts and vice versa |
| Go key-name whitespace = JS `\s` (unicode.IsSpace minus U+0085, plus U+FEFF) | crypto-ts validates names with `/[^\s+]/u`; sets checked equal over all code points |
| Go `SignerFromJWK` rejects a JWK whose public key does not match its seed | a mismatched key would sign under the wrong key id |
| Go sizes `uint64`, checkpoint size capped at 2^53-1 | same accept/reject as crypto-ts |
| Artifacts jurisdiction not set | no jurisdiction option in Artifacts docs (2026-11-28) |
| Raw smart-HTTP receive-pack, not isomorphic-git | zero deps, no fs, no fetch; isomorphic-git needs parent objects locally and walks the full tree; worker + crypto-ts + git bundle ~23 KiB |
| Push only objects on written paths, non-thin pack (no deltas) | ~9 objects / ~4 KB per seal; cost tracks path depth, not repo size |
| Base trees via binding `readTree`, DO keeps head commit + tree | no git fetch; only directories on written paths are read |
| Ref update old oid = stored head, never force | server compare-and-swap: moved head -> `ng refs/heads/main <reason>` (prod `stale ref`, git `incorrect old value provided`); match on `ng`, never the reason; fast-forward only |
| Missing base tree fails the seal | treating it as empty would drop committed files |
| Commit timestamp fixed before push | commit SHA deterministic, so a retry can check whether HEAD already equals it |
| Seal commit = f(head, note, entries, sealedAt) only; pending seal saved in meta before the push and reused until recorded | idempotent on toSeq across alarm retries and DO restarts: same note + sealedAt rebuild the same SHA, a landed push is recognized |
| One seal covers the whole backlog; `MAX_BATCH` only triggers an early alarm | root comes from the frontier, which only knows the current size; ceiling: a long outage seals one large commit, cap the range with stored subtree hashes if that fails |
| No `last_sealed_size` meta; sealed size = max checkpoint size | one source of truth, nothing to drift |
| `alarm()` never throws; failure -> `seal_fail` + fixed 60 s retry | a thrown alarm is retried a few times then dropped, leaving entries unsealed; upgrade to exponential backoff if outages run long |
| Alarm scheduled only once a repo is recorded; `init` schedules it for entries appended earlier | append before init allowed, sealing waits for the repo |
| JSONL line = `canonicalJson({event?, leaf_hash, received_at, seq})` | one format for both payload modes; `event` re-derives `leaf_hash`, `hash_only` still has seq + leaf |
| HEAD read before every push attempt | equal to ours -> done (covers a landed push with a lost reply); not ours and not expected -> `git_push_rejected`, no retry, no push |
| 3 push attempts, backoff 250 ms then 500 ms; any `ng`, HTTP or thrown error retried | short blips absorbed in-call; longer outages left to the seal alarm's retry |
| Entries day dir from the UTC date of `sealedAt` | path independent of deployment time zone |
| Flat `checkpoints/` dir rewritten every seal | O(checkpoint count) tree bytes per push; shard by size prefix if it hurts |
| Leaf = `leafHash(UTF-8(canonicalJson(event)))`, event only | `hash_only` apps recompute it from their own copy; seq bound by tree position; `received_at` stored, not hashed |
| Retries dedupe on `event_id` | same content returns the receipt first issued; different content -> `event_id_conflict` |
| `prev_size` stored per entry | retries and `getReceipt` return the receipt as first issued |
| First write pins `entity_id` in `meta` | a misrouted event cannot join another ledger; `ctx.id.name` only confirmed in local workerd |
| No `sealed` column; sealed iff seq < max checkpoint size | entries never updated, seal writes no per-entry rows |
| Frontier rows keyed by level; append deletes lower levels, inserts one | ~2 row writes per append amortized, O(log n) worst case |
| Frontier read from SQLite on every append, no in-memory copy | a rolled-back `transactionSync` cannot leave a stale cache |
| Batch = one `transactionSync`; any bad event rolls back all | receipts all-or-nothing |
| DO RPC errors thrown as `LedgerError`/`CryptoError` with `code` | own fields survive DO RPC (checked in workerd); caller maps `code` |
| `keys.json` in Secrets Store (`KEYS_JSON`), not in code | sits next to the private JWKs it describes; rotation updates all three without a deploy |
| Signers must equal the manifest's active keys (name + key id), else `key_mismatch` | a checkpoint must verify against the keys published in the repo |
| entity_id charset = Artifacts repo-name charset (`[A-Za-z0-9._-]+`), enforced in append and `init` | every ledger can get a repo `entity-<id>` |
| `init` adopts an existing HEAD only if it is a root commit whose `checkpoints/0` is this origin's empty checkpoint signed by every active key; else `corrupt_state` | covers a crash between push and meta write; never adopts foreign history |
| No lock on concurrent `init`; the loser sees a moved HEAD (or `ng`) and fails `git_push_rejected` | retry is idempotent once one push is recorded |
| `init` on a recorded ledger only updates `witness_email` | idempotent upsert; no network, no secret reads |
| Secrets read only when a checkpoint is signed or verified | recorded-ledger `init` touches no secrets |
| `checkpoints/latest` written from the first commit | readers never special-case an unsealed repo |
| Witness run, cosign and self-check share the seal alarm; alarm = min(seal, seal retry, cosign push retry, `witness_due_at`, `self_check_due_at`) | one alarm per DO; a ledger with a witness wakes once a day even when idle |
| Seal job runs before the witness job in one alarm | the email carries the newest checkpoint |
| Witness run claimed (`witness_due_at` advanced) before the send | a failed send retries at the next daily run instead of looping the alarm; at most one daily email even across crashes |
| Email sent only when the latest checkpoint is newer than `last_witness_size` | idle ledgers send nothing; the first run sends checkpoint 0, pinning origin + key ids at the witness |
| New witness address clears `last_witness_*`; same address is a no-op | the new inbox holds no copy yet, so it gets the latest checkpoint at the next run |
| First witness email at the next witness hour, not at `init` | one schedule rule; deterministic tests |
| Daily hour in `WITNESS_TZ` via `Intl`, two-pass offset | DST-correct with no tz library; a DST gap hour shifts the run by the gap |
| Alert rules in LedgerDO, emailed to `ALERT_EMAIL`, not Cloudflare Monitors | versioned and tested in the repo, any plan, exact per-entity state; ceiling: an email outage cannot email itself (logs still land), add a Monitor on `alert_raised` for another channel |
| Alerts raised / cleared only on change, state in meta | a 60 s seal retry loop sends one email, not one per minute |
| Signing vs push failure split by stage (before / after the pending seal is saved), not by error code | keys, signer, crypto and config errors all happen before the push |
| Metrics are log fields (Workers Logs Query Builder), no Analytics Engine | every number is already in a per-seal log line; no extra binding or writes |
| Self-check skipped while a pending seal exists | a push that landed but was not recorded would look like a moved HEAD |
| First alarm only schedules the self-check | ledgers deployed before S11 pick it up without migration; a fresh `init` is not checked at once |
| Self-check that throws = fault `check_error` | a check that cannot run alerts instead of passing silently |
| Self-check verifies with the current active keys only | ceiling: key rotation (planned) must accept the previous key until the next seal |
| Self-check rehashes all stored leaves | O(size) once a day; compare against the frontier when nothing is pending if it gets slow |
| `resendWitness` sends inside the RPC, not via the alarm | caller learns the outcome; append path still has no outbound IO |
| Send errors wrapped as `email_send_failed` | one code for the worker to map; binding error text kept in the message |
| Signed note in the email body as is, no attachment | readable copy; switch to an attachment if prod mail folds the ~4.4 KB ML-DSA signature line |
| Creation token revoked; each push mints a 300 s write token | creation token TTL is not ours to choose |
| `head_tree` stored next to `head_sha` | seal reads base trees without reading the commit |
| `key_name` meta not stored | checkpoint notes name their keys; add when rotation needs it |
| crypto-ts key types taken from global `crypto.subtle` | same source typechecks under Node types and workerd types |
| DO tests in workerd via `@cloudflare/vitest-plugin` | real SQLite, `transactionSync`, RPC; `node:sqlite` shim would not be workerd |
| Token service in the Worker, not a LedgerDO RPC | tokens are repo state, not ledger state; no single-writer ordering needed, no extra DO hop |
| Token audit trail = a normal LedgerDO under reserved id `_admin` | same append, seal, git and witness path as any entity; no second DO class |
| `_admin` `init` called before every token record, witness `ADMIN_WITNESS_EMAIL` | self-provisioning; idempotent and local once the repo exists; ceiling: one extra DO call per token action |
| Token issued, then recorded; record failure revokes the token | no live token missing from the admin ledger |
| Token revoked, then recorded | a failed record leaves a dead token, never a live one marked revoked |
| HMAC over `ts\nMETHOD\npath?query\nbody`, not body + ts only | a captured GET cannot be replayed on another path or entity inside the skew window |
| HMAC and bearer compared with `timingSafeEqual` (bearer via SHA-256 digests) | constant time; digests hide the token length |
| Empty `API_HMAC_SECRET` / `ADMIN_TOKEN` -> `invalid_config` | an empty key would let anyone sign or match |
| Envelope validated by hand-written guards, not zod | ~40 lines, no runtime dependency in the Worker bundle |
| Envelope rejects unknown fields | fields can be added later without changing old events' meaning |
| Rate limit checked after auth, backend routes only, keyed by entity_id | unauthenticated traffic cannot spend an entity's quota |
| Request body capped at 1 MiB, batch at `MAX_BATCH` events | bounded DO transaction and memory per request |
| 5xx bodies carry only `error` + `request_id` | internals stay in logs; the request id finds them |
| Route and method lookups use own keys only | path segments are client input; `constructor` etc. never resolve |
| Batch body `{ events }`, response `{ receipts }` | object bodies take new fields without breaking clients |
| SDK `hash_only`: `data` -> `{ "sha256": <std base64 SHA-256(UTF-8(canonicalJson(data)))> }`, other fields in clear | payload stays in the app; leaf is recomputable from the app's copy; `actor`/`ip`/`device` left out by the app if sensitive |
| `dataHash` in crypto-ts / go/crypto with shared vectors, not in the SDKs | byte-identical rule; ledger-verify `payloads` (S10) reuses it |
| SDK takes `event_id`, `type`, `ts` from the app, no defaults | a defaulted `ts` would turn an app retry after a crash into `event_id_conflict` |
| SDK retries 429, 5xx, network errors; 3 attempts, full-jitter backoff from 200 ms; other 4xx never | every SDK call is idempotent on the server; jitter spreads clients hitting one rate limit |
| SDK re-signs each attempt, same body + `X-Request-Id` | fresh ts stays in the 300 s window; server dedupes on `event_id`; one request id per call in logs |
| SDK does not chunk batches | server batch is atomic; over `MAX_BATCH` -> 400 |
| SDK does not log; errors carry `code`, `status`, `request_id` | library leaves logging to the app; request id finds the Worker logs |
| TS SDK signs with Web Crypto HMAC | same client runs in Node and Workers |
| Go proof contract type named `InclusionProofJSON` | `InclusionProof` is the Go proof function |
| Contract types (`InitResult`) live in crypto-ts `contract.ts` / `go/crypto/contract.go` | one contract module per language; SDKs and Worker share them |
| ledger-verify requires an ML-DSA-65 and an Ed25519 signature from trusted keys on every checkpoint | a checkpoint carrying only the classical signature is a downgrade, not intact |
| ledger-verify trusts every key ever in `keys/keys.json` by default; `--keys` pins an outside copy | rotation keeps old checkpoints valid; an attacker who appends a key fools `check` but not `compare` (held note's keys) or `check --keys` |
| Replay stops at the first bad entry | later seqs cannot be placed in the tree; `first_bad_seq` stays exact |
| `first_bad_seq` = lowest seq not proven intact; root mismatches reported as ranges | one root cannot name the changed leaf; the bound is the largest checkpoint signed by the held note's keys whose root the entries still match |
| No explicit consistency proofs in `check` | every root is recomputed from one leaf sequence, so consecutive checkpoints are consistent by construction; explicit proofs would cost O(n * checkpoints) |
| ledger-verify flags unknown files under `entries/` and `checkpoints/` | the ledger writes a fixed layout; `<size>.cosig` is accepted only next to `checkpoints/<size>` |
| External witness cosign runs in the daily witness slot, after the email | one schedule; at most one cosign commit per entity per day; the witness sees the checkpoint the inbox got |
| Each entity is its own tlog origin at the witness | per-entity isolation as everywhere else; ceiling: an operator must register every entity origin + our Ed25519 key |
| Cosignatures verified before they are stored; only the configured key's line kept | the repo never holds unverified bytes; other lines in a reply are ignored as C2SP requires |
| `.cosig` lives in its own commit, saved as `pending_cosign` before the push | a lost reply would leave `head_sha` stale and block every seal; a fixed commit time rebuilds the same SHA so the retry recognizes it |
| Witness size tracked in `cosigned_sizes`, 409 corrects it with one retry | idle ledgers send no request; lost state heals from the size the witness reports |
| Ed25519 (`0x04`) and ML-DSA-44 (`0x06`) cosignatures | `0x04` is what deployed witnesses sign today; C2SP says new witnesses SHOULD use ML-DSA-44, which keeps the third-party copy post-quantum too |
| Entity repo `README.md` template does not list `.cosig` | changing it changes every new initial commit and `repo.json`; ceiling: auditors learn the file from ledger-verify docs, add the line with the next repo-format change |
| Witness monitoring endpoint (`GET <prefix>/<origin hash>/checkpoint`) not used | optional for witnesses; the repo `.cosig` files plus `--witness` cover the audit; add it if auditors need the witness's own latest copy (like `compare` with the email) |
| Cosignature vector signed by transparency-dev/formats (test-only) | no live witness has our origins; the reference implementation is the interop check |
| `--witness` cosig check: pinned witness lines must verify, >= 1 cosig per pinned witness | a forger who re-signs checkpoints with their own key (passes `check`) cannot fix the witness lines; deleting them leaves `missing_cosig`; cosigs older than the forgery still verify, so coverage up to the forged range shows in `cosigned` |
| Held checkpoint found in text: checkpoint lines, blank line, em-dash lines (CRLF normalized) | witness emails can be saved as text without editing; raw MIME (`.eml` quoted-printable) not decoded |
| SDKs cover the write path only: init, append, appendBatch, latest checkpoint, inclusion proof; Go also `ResendWitness` | what an app backend needs per record; ceiling: receipt, consistency proof, checkpoint by size, witness email and admin calls (and TS resend) go through the HTTP API directly |
| No CI workflow; TS and Go gates and the `integration` tag run locally | single maintainer; ceiling: add a GitHub Actions workflow running `pnpm -r typecheck lint test` and `go test -race` before outside contributions |
| `clone` shells out to the git CLI | auditors have git; go-git would add a large dependency tree for one call |
| Clone token passed via `GIT_CONFIG_*` env, `GIT_ASKPASS` and `credential.helper` cleared | token stays out of argv and `.git/config`; IDE terminals export `GIT_ASKPASS`, which made a 401 hang instead of fail (found on prod 2026-11-29) |
| ledger-verify checks run over `io/fs.FS` | `os.DirFS` in the CLI, `fstest.MapFS` in tests; no temp repos for tamper cases |
| Repo format pinned by `testdata/vectors/repo.json`, built from worker `core/repo-files.ts` | ledger-verify tests read exactly what the worker writes; the TS test fails on drift (signatures compared by verification, ML-DSA signing is randomized) |
| Go SDK checks required fields by key presence (`map[string]json.RawMessage`), after typed decode | `encoding/json` leaves missing/null fields at zero; key check matches the TS guards and still accepts added fields |
