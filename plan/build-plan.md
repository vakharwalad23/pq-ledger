# PQ Ledger on Cloudflare - Build Plan

Entity = any unit that gets its own ledger (user, account, tenant, device, order book, etc.).

## Status

Status: `todo` | `in-progress` | `done` | `blocked`

| Session | Step | Branch | Depends on | Status | Notes |
|---|---|---|---|---|---|
| S01 | 1, 2 | feat/s01-setup-keygen | - | done | Deployed at ledger.dhruvvakharwala.dev; prod keys k1 (2c01c7ad, 74b3a971) and .env secrets exist only locally, back up.<br>ML-DSA-65 sig type `0xff + "ML-DSA-65"`; vkey base64 may contain `+` (split on first two); signed-note em dash must be written `\u2014`.<br>No go.mod until S04 (go checks skipped); Artifacts namespace is implicit; email DNS records were added by hand. |
| S02 | 3 | feat/s02-crypto-ts | 1 | done | Hashing is sync `node:crypto` createHash (for transactionSync), signing is Web Crypto JWK; only Node-tested, confirm both in workerd in S05.<br>S04 Go: JCS sorts keys by UTF-16 units, base64 strict, Go json turns lone surrogates into U+FFFD (read invalid vectors raw); hybrid ML-DSA vector is self-signed, Go verify is the cross-check.<br>Receipt: seq 0-based, hashes std base64, received_at unix ms, prev_size = latest checkpoint size at accept; frontier = nodes largest-first (6a may reshape `frontier` table). |
| S03 | 5 (spike) | spike/s03-artifacts-push | 1 | done | Push proven from deployed DO (prod) and local simulator: raw receive-pack (isomorphic-git dropped), `Bearer` token, new repo empty (old oid 0*40), base trees via `readTree`; spike repos deleted.<br>S05: worker cannot typecheck crypto-ts (`node:crypto` webcrypto `CryptoKey`/`JsonWebKey` clash with workers types; workers `JsonWebKey` needs `kty`); signing + sync hashing confirmed in workerd.<br>S06: git module built but unwired; add head commit + tree in SQLite, retry, toSeq idempotency, `push_ok`/`push_fail`; stale head `ng` reason differs (prod `stale ref`, git `incorrect old value provided`): treat any `ng` as rejected, re-read HEAD; flat `checkpoints/` tree grows per seal. |
| S04 | 4 | feat/s04-crypto-go | 3 | done | `go/crypto` (module `github.com/vakharwalad23/pq-ledger/go`): `CanonicalJSON` takes JSON text (`json.Marshal` Go values first); sizes `uint64`, checkpoint capped 2^53-1; errors are `Err*` sentinels with the TS code texts; `SignerFromJWK` takes Web Crypto JWK bytes.<br>ML-DSA-65 via circl v1.6.5 until stdlib `crypto/mldsa` is public; Go-signed notes verify in crypto-ts and vice versa; `signed-note.json` gained `jwk` test-only keys.<br>S09/S10: staticcheck via `go run ...@v0.8.2` (a go1.24-built binary cannot load the module); no CI workflow yet, Go gates are local; in Go source write the em dash as `\xe2\x80\x94`, never a raw char. |
| S05 | 6a | feat/s05-ledger-do-append | 3 | done | Leaf = `leafHash(canonicalJson(event))`, event only; dedupe on `event_id` (other content -> `event_id_conflict`); `prev_size` stored per entry; no `sealed` column (sealed iff seq < `last_sealed_size`); first append pins `meta.entity_id`.<br>S06: append does not schedule the alarm yet (`setAlarm` needs `alarm()`); `init`, `getCheckpoint`, `status` left; schema is `CREATE TABLE IF NOT EXISTS`, no migrations (nothing deployed), `checkpoints.commit_sha` NOT NULL.<br>DO tests run in workerd via `@cloudflare/vitest-plugin`: wrap RPC calls in `Promise.resolve` before `expect().rejects`. S08: RPC errors keep `code`, DO does not log failures. S10: Go proof types not added. |
| S06 | 5, 6b, 7 | feat/s06-seal-push-provision | 5 spike, 6a | done | Built: `init` provisions `entity-<id>` (README, keys, signed checkpoint 0 + latest; adopts a crash-left root commit); alarm seal (pending seal saved before push, one commit per backlog, `seal_fail` + 60 s retry); HEAD-checked 3-try push; `getCheckpoint`, `status`; JSONL `canonicalJson({event?, leaf_hash, received_at, seq})`.<br>Deploy: create prod `KEYS_JSON` secret first (README); new var `GIT_AUTHOR_EMAIL`; no `last_sealed_size`/`key_name` meta (sealed size = max checkpoint size).<br>S07: witness job joins the same alarm (reschedule = min of seal, witness) + `setWitnessEmail`; S08: `issueAuditToken`, worker maps RPC error codes; append before init allowed, sealing waits for the repo. |
| S07 | 8 | feat/s07-witness | 6b | done | Built: witness job in the seal alarm (seal first; run claimed via `witness_due_at` before send, failure -> `witness_fail`, retry next day), `setWitnessEmail`, `resendWitness`, status `last_witness_*`; first email at the next witness hour after `init`.<br>Deploy: new vars `WITNESS_FROM`, `VERIFY_URL`; check a prod email keeps the ~4.4 KB ML-DSA signature line intact (attach the note if folded); post-acceptance bounces are invisible to the DO.<br>S08: serve `GET /verify`, route `PUT /witness` -> `setWitnessEmail`, `POST /witness:resend` -> `resendWitness`, map `email_send_failed`; step 9 deferred to S14. |
| S08 | 10, 11 | feat/s08-api-tokens | 6b | done | Built: v1 API (`http/router`), HMAC over `ts\nMETHOD\npath?query\nbody` (300 s), admin bearer, strict envelope (no zod), 1 MiB body cap, rate limit 100/10 s per entity, `/verify`, keys route; token service in the Worker (no DO RPC), issue/revoke recorded in LedgerDO `_admin`, failed record revokes the token.<br>Deploy: new var `ADMIN_WITNESS_EMAIL` (set a real inbox), binding `ENTITY_RATE_LIMIT`; prod `KEYS_JSON` must exist first (first token action provisions `entity-_admin`).<br>S09: SDK signs method + path + query; batch `{ events }` -> `{ receipts }`; audit token `{ remote, token, token_id, expires_at }`; retry 429/5xx with the same `event_id`. |
| S09 | 12 | feat/s09-sdks | 11 | done | Built: TS `LedgerClient` (Web Crypto HMAC, injectable `fetch`) + Go `sdk.Client`: init, append, appendBatch, getCheckpoint (latest), getInclusionProof; retry 429/5xx/network 3x jittered, re-signed, same body + `X-Request-Id`; `hash_only` `data` -> `{ sha256: dataHash(data) }`; `sdk.json` vectors also checked by worker `checkHmac`.<br>Go `InclusionProof` is the proof func, so the contract type is `InclusionProofJSON`; `InitResult` moved to crypto-ts `contract.ts` / `go/crypto/contract.go`; Go SDK decodes missing response fields as zero (TS has shape guards).<br>S10: `ledger-verify payloads` rebuilds the hash_only envelope with `crypto.DataHash`; Go consistency proof type still missing (name it `ConsistencyProofJSON`); SDK skipped getReceipt, consistency, witness, admin, checkpoint by size. |
| S10 | 13 | feat/s10-verify-cli | 4, 7 | done | Built: `go/cmd/ledger-verify` clone (git CLI) / check / compare / payloads / inclusion over `io/fs`, exit 0/1/2, `--json`, `--keys` pins trust; every checkpoint needs an ML-DSA-65 + an Ed25519 trusted signature; `first_bad_seq` exact for entry faults, else a range from the last checkpoint the held note's keys signed; consistency implied by replay (no explicit proofs); Go SDK rejects responses missing required fields.<br>Prod 2026-11-29: Artifacts read token works as Bearer extraHeader for clone; clone clears `GIT_ASKPASS` + `credential.helper` (VS Code askpass hung on a 401); `testdata/vectors/repo.json` pins the repo format (`UPDATE_VECTORS=1` regenerates); raw `.eml` not decoded.<br>S12: CLI tamper cases already in `repo_test.go`, add real-repo integration; S13: force-push demo = `forcePush` test helper pattern; S14: `.cosig` reported `unexpected_file` until defined, add Go `ConsistencyProofJSON`. |
| S11 | 14 | feat/s11-observability | 11 | done | Built: daily alarm self-check (`head_moved`/`latest_mismatch`/`bad_signature`/`root_mismatch`/`check_error`; skipped while a pending seal exists; first alarm only schedules it); DO alerts `seal_failing` (3 runs), `signing_failed` (fails before the pending seal), `backlog` (>1000), `witness_failing`, `self_check_failed`, logged on raise/clear, one email to `ALERT_EMAIL` per raise; metrics = log fields (`pending`, `checkpoint_count`) in Workers Logs Query Builder.<br>Deploy: new vars `ALERT_EMAIL`, `ALERT_SEAL_FAILS`, `ALERT_BACKLOG`, `SELF_CHECK_INTERVAL_MS` + `observability.enabled` (prod Workers Logs state before S11 unchecked); Cloudflare Monitor on `alert_raised` optional, not set up; alert email not retried.<br>Later: key rotation must let the self-check accept the previous key until the next seal; self-check rehashes all leaves (O(size)/day); S12: DO tests read alert state from meta and logs via `console` spies (`test/observability.test.ts`). |
| S12 | 15 | feat/s12-tests | all | done | Built: live Go tests behind `-tags integration` (`go/cmd/ledger-verify/integration_test.go`): `TestRealRepo` (append, seal lands in real Artifacts, 600 s audit token, clone + check + compare + inclusion) and `TestLoad` (batch 1/100/500: events/s, p50, append-to-checkpoint; numbers in architecture `Capacity`); vector, DO and CLI tamper bullets were already covered by S02-S10 tests, none added.<br>Prod 2026-11-29: both pass on `smoke-v020` + new entity `load-s12` (6.6k events, daily witness email); local `pnpm dev` runs `TestLoad` but clone refuses the simulator's http remote; local Secrets Store seeded with throwaway keys (`.wrangler/state`).<br>S13: tamper demo can reuse the `liveLedger` helpers (append, `waitSealed`, `issueAuditToken`); no CI runs the integration tag; dependency `all` read as S01-S11 (step 9 is S14). |
| S13 | 16 | feat/s13-tamper-demo | 13 | done | Built: live `TestTamperDemo` (`-tags integration`): fresh `tamper-demo-<id>`, 100 events in 10 seals, Go SDK `ResendWitness` emails size 100; attacker forges seq 42 (shared `attacker.forge`, also `TestForcePush`), re-signs 50-100, force-pushes with a `wrangler artifacts repos issue-token --scope write` token; `check` alone intact, `check --keys` + `compare` with the email -> first bad seq 40.<br>Prod 2026-11-29: passed in 91 s on `tamper-demo-fngktlny`; Artifacts accepts force push (history mutable with account access); location granularity = one seal (40..49), not the edited seq; terminal + email recording is manual (README), not in repo.<br>Each run leaves a broken entity (foreign HEAD: no seals, daily `self_check_failed` expected, unobserved); TS SDK has no resend; S14: `.cosig` support + Go `ConsistencyProofJSON` still open. |
| S14 | 9 | feat/s14-external-witness | 6b, 13 | done | Built: daily cosign after the witness email for each `EXTERNAL_WITNESSES` entry (`{url, vkey}`, empty = off): C2SP `add-checkpoint` with a consistency proof from `cosigned_sizes` (one 409 retry), Ed25519 `0x04` / ML-DSA-44 `0x06` lines verified, then committed to `checkpoints/<size>.cosig`; `pending_cosign` is pushed first in every alarm (same SHA); `ledger-verify --witness` (`bad_cosig`, `missing_cosig`, `cosigned`); Go `ConsistencyProofJSON`.<br>No live witness (an operator must register every entity origin + our Ed25519 vkey); interop = `cosignature.json` signed by test-only transparency-dev/formats v0.1.1 (Go stays 1.25); ML-DSA-44 verify confirmed in workerd; the Write tool decodes `\u` escapes in raw strings, build the backslash with `\x5c`.<br>Deploy: new var `EXTERNAL_WITNESSES` (empty, no behavior change); not built: cosign alert, `.cosig` line in the repo README template, witness monitoring endpoint; next: `v1.0.0` release PR dev -> main (merge commit). |

Milestones (dev -> main, tag):
- `v0.1.0` after S06: append + seal + push working end to end
- `v0.2.0` after S10: witness, API, SDKs, verifier
- `v1.0.0` after S14 (external witness)

## Build Order

1. Cloudflare project setup
2. Key generation tool
3. Core crypto library (TypeScript)
4. Core crypto library (Go, parity with #3)
5. Git push module
6. Ledger Durable Object
7. Repo provisioning module
8. Witness email module
9. External witness client
10. Token service
11. Ledger Worker (public API)
12. Client SDKs
13. ledger-verify CLI (Go)
14. Observability and alerts
15. Test suite
16. Tamper demo

---

## 1. Cloudflare Project Setup

- Workers Paid plan
- Worker: `ledger-worker`
- Durable Object class: `LedgerDO` (SQLite-backed, `new_sqlite_classes` migration)
- Artifacts namespace: `ledger` (no jurisdiction option in Artifacts docs)
- Email Service: verified sending domain (`ledger@<your-domain>`)
- Secrets Store entries:
  - `MLDSA_PRIVATE_KEY` (JWK, AKP)
  - `ED25519_PRIVATE_KEY` (JWK)
  - `API_HMAC_SECRET` (app backend auth)
  - `ADMIN_TOKEN`
- Compatibility flags: `webcrypto_modern_algorithms`, `nodejs_compat`
- Custom domain: `ledger.<your-domain>`
- Env vars: `ORIGIN_PREFIX` (`<your-domain>/ledger/v1/`), `KEY_NAME` (`<your-domain>.ledger.k1`), `SEAL_INTERVAL_MS`, `MAX_BATCH`, `WITNESS_EMAIL_HOUR`, `WITNESS_TZ`, `PAYLOAD_MODE` (`full` | `hash_only`), `EVENT_TYPES` (allowed list, optional)

## 2. Key Generation Tool

- CLI script (Node or Worker-local) using Web Crypto
- Generate ML-DSA-65 keypair
- Generate Ed25519 keypair
- Export private keys as JWK -> Secrets Store
- Export public keys -> `keys/ledger-mldsa65.pub`, `keys/ledger-ed25519.pub`
- Compute key ID per C2SP signed-note (`SHA-256(name || 0x0A || sigtype || pubkey)[:4]`)
- Output `keys.json` manifest: name, key IDs, algorithms, created_at, valid_from
- Rotation mode: generate new key, keep old public key, emit rotation manifest

## 3. Core Crypto Library (TypeScript)

- `canonicalJson(obj)`: sorted keys, no whitespace, UTF-8, RFC 8785 style
- `leafHash(bytes)`: `SHA-256(0x00 || bytes)`
- `nodeHash(l, r)`: `SHA-256(0x01 || l || r)`
- `merkleRoot(leaves)`: RFC 6962 / RFC 9162 tree hash
- Incremental tree: store compact range (right-edge frontier) so root updates are O(log n)
- `inclusionProof(index, size)`
- `consistencyProof(oldSize, newSize)`
- `verifyInclusion`, `verifyConsistency`
- Checkpoint (C2SP tlog-checkpoint):
  - `encodeCheckpoint({ origin, size, root, extensions })`
  - `parseCheckpoint(text)`
- Signed note (C2SP signed-note):
  - `signNote(body, [mldsaKey, ed25519Key])` -> body + signature lines
  - `verifyNote(text, publicKeys)` -> which signatures valid
- Receipt type: `{ entity_id, seq, leaf_hash, received_at, prev_size }`
- Zero dependencies: Web Crypto for signing, `node:crypto` `createHash` for hashing (sync, so LedgerDO can hash inside `transactionSync`)

## 4. Core Crypto Library (Go)

- Same functions as #3, byte-identical outputs
- ML-DSA via `crypto/mldsa` (or vetted library until stdlib exposes it)
- Ed25519 via stdlib
- Shared test vectors JSON consumed by both #3 and #4

## 5. Git Push Module

- Runs inside `LedgerDO`
- Raw git smart-HTTP receive-pack, zero deps (built in S03: `core/git-objects`, `core/git-tree`, `core/receive-pack`, `adapters/artifacts-git`)
- Keep last commit SHA + tree in DO SQLite; read only dirs on written paths via binding `readTree` (no fetch)
- Build commit containing:
  - `entries/YYYY/MM/DD/<fromSeq>-<toSeq>.jsonl`
  - `checkpoints/<size>` (signed note)
  - `checkpoints/latest`
- Commit message: `seal <fromSeq>-<toSeq> size=<size> root=<rootB64>`
- Author/committer: `ledger-bot`
- Push `POST <remote>/git-receive-pack` with `Bearer` short-TTL write token (`repo.createToken("write", 300)`); pack holds only new objects
- Fast-forward only, never force: old oid = stored head, server rejects a moved head with `ng`; reason text varies by server, so treat any `ng` as rejected and re-read HEAD
- Retry with backoff, idempotent on `toSeq`: fix commit timestamp before push so the SHA is deterministic; skip if HEAD already equals it
- Return commit SHA

## 6. Ledger Durable Object (`LedgerDO`)

One instance per entity (`idFromName(entity_id)`).

SQLite tables:
- `entries(seq INTEGER PK, event_id TEXT UNIQUE, leaf_hash BLOB, payload TEXT NULL, received_at INTEGER, prev_size INTEGER)`; sealed iff `seq < last_sealed_size` (no per-entry flag)
- `frontier(level INTEGER PK, hash BLOB)`: one row per set bit of size
- `checkpoints(size INTEGER PK, root BLOB, note TEXT, commit_sha TEXT, created_at INTEGER)`
- `meta(key TEXT PK, value TEXT)`: `entity_id`, `repo_name`, `head_sha`, `head_tree`, `pending_seal`, `witness_email`, `last_witness_size`, `last_witness_at`; sealed size = max checkpoint size

RPC methods:
- `init(entity_id, witness_email)`: provision repo via #7, write meta
- `append(event)`: validate, canonicalize, leaf hash (canonical event only), dedupe `event_id`, assign seq, insert, update frontier, schedule alarm if none (S06), return receipt
- `appendBatch(events[])`: same, single transaction
- `getReceipt(seq)`
- `getCheckpoint(size?)`: latest or specific
- `getInclusionProof(seq, size)`
- `getConsistencyProof(oldSize, newSize)`
- `setWitnessEmail(email)`
- `issueAuditToken(ttl)`: via #10
- `status()`: size, last sealed size, head SHA, pending count, last witness

Alarm handler (single alarm, multiplexed):
- Seal job (if unsealed entries and `SEAL_INTERVAL_MS` elapsed or `MAX_BATCH` reached):
  - compute root from frontier
  - build checkpoint, sign with ML-DSA-65 + Ed25519
  - write JSONL of unsealed range (payload or hash only per `PAYLOAD_MODE`)
  - push via #5
  - mark entries sealed, insert checkpoint row, update `head_sha`, `last_sealed_size`
- Witness job (daily at `WITNESS_EMAIL_HOUR` in `WITNESS_TZ`):
  - if `last_sealed_size > last_witness_size`, send latest checkpoint via #8
  - optionally submit to external witness via #9, store cosignatures
- Reschedule next alarm (min of next seal, next witness)

Invariants:
- seq strictly increasing, no gaps
- never mutate or delete `entries`
- one entity per DO: first write pins `meta.entity_id`
- checkpoint size monotonic

## 7. Repo Provisioning Module

- `env.ARTIFACTS.create("entity-<entity_id>", { description, setDefaultBranch: "main" })`
- Initial commit:
  - `README.md` (verify instructions)
  - `keys/ledger-mldsa65.pub`, `keys/ledger-ed25519.pub`, `keys/keys.json`
  - `checkpoints/0` and `checkpoints/latest` (empty tree checkpoint, signed)
- Public keys from Secrets Store `KEYS_JSON`; signers must be its active keys
- Store `repo_name`, initial `head_sha` in DO meta
- Idempotent: if repo exists, read HEAD and reuse

## 8. Witness Email Module

- Email Service binding `EMAIL`
- Template (plain text):
  - entity ID
  - entry count (size)
  - root hash
  - full signed checkpoint block
  - verify instructions link
- Subject: `Your ledger checkpoint: <size> entries`
- Send log in DO `meta` (`last_witness_size`, `last_witness_at`)
- Bounce/failure -> log + retry next day
- On-demand re-send of latest checkpoint

## 9. External Witness Client

Deferred to S14 (optional).

- C2SP tlog-witness protocol client
- `add-checkpoint` request with consistency proof from last witnessed size
- Store returned cosignatures alongside checkpoint (`checkpoints/<size>.cosig`)
- Configurable witness list + public keys

## 10. Token Service

- `repo.createToken("read", ttl)` for auditors (default 24h)
- `repo.createToken("write", 300)` internal only, used by #5
- `repo.listTokens()`, `repo.revokeToken(id)`
- Every token issued recorded as an entry of type `token_issued` in a separate admin ledger DO

## 11. Ledger Worker (Public API)

Auth:
- App backend routes: HMAC-SHA256 over body + timestamp header (`X-Ledger-Sig`, `X-Ledger-Ts`), 5 min skew window
- Admin routes: `ADMIN_TOKEN` bearer
- Public routes: `/verify`, `/.well-known/ledger-keys.json`

Routes:
- `POST /v1/entities/:id/init` (backend)
- `POST /v1/entities/:id/events` (backend) -> receipt
- `POST /v1/entities/:id/events:batch` (backend) -> receipts
- `GET  /v1/entities/:id/receipts/:seq` (backend)
- `GET  /v1/entities/:id/checkpoint` (backend, optional `?size=`)
- `GET  /v1/entities/:id/proof/inclusion?seq=&size=` (backend)
- `GET  /v1/entities/:id/proof/consistency?old=&new=` (backend)
- `PUT  /v1/entities/:id/witness` (backend) set witness email
- `POST /v1/entities/:id/witness:resend` (backend)
- `POST /v1/entities/:id/audit-token` (admin) -> `{ remote, token, expiresAt }`
- `GET  /v1/entities/:id/status` (admin)
- `GET  /.well-known/ledger-keys.json` (public)
- `GET  /verify` (public) plain-text verify instructions, linked from witness emails (`VERIFY_URL`)

Wiring:
- `env.LEDGER` -> `LedgerDO` namespace, `idFromName(entity_id)`
- `env.ARTIFACTS` -> Artifacts namespace binding
- `env.EMAIL` -> Email Service binding
- `env.MLDSA_PRIVATE_KEY`, `env.ED25519_PRIVATE_KEY`, `env.API_HMAC_SECRET`, `env.ADMIN_TOKEN` -> Secrets Store bindings (one per secret)
- Validation: hand-written event envelope guards (zod dropped in S08), optional `EVENT_TYPES` allowlist
- Rate limit per entity ID

## 12. Client SDKs

- Go and TypeScript clients
- `Init(entityID, witnessEmail)`
- `Append(entityID, event) -> Receipt`
- `AppendBatch(entityID, events) -> []Receipt`
- `GetCheckpoint(entityID)`
- `GetInclusionProof(entityID, seq, size)`
- HMAC signing, retries with idempotency key (`event_id`)
- Store receipt (seq, leaf_hash) next to the source record in the app database
- Event envelope: `event_id`, `type`, `entity_id`, `ts`, `actor`, `ip`, `device`, `data`
- Event `type`: free-form string defined by the app (e.g. `login`, `record_created`, `record_updated`, `record_deleted`, `permission_change`, `payment`, `config_change`)
- `hash_only` mode: SDK sends payload hash, payload stays in the app's own store

## 13. ledger-verify CLI (Go)

Commands:
- `ledger-verify clone <remote> --token <t>`
- `ledger-verify check <repo-dir>`:
  - load `keys/`
  - replay all `entries/*.jsonl` in seq order
  - check no gaps, no duplicates
  - recompute leaf hashes and Merkle roots at every checkpoint size
  - verify ML-DSA-65 and Ed25519 signatures on every checkpoint
  - verify consistency between consecutive checkpoints
  - verify external witness cosignatures if present
- `ledger-verify compare <repo-dir> --checkpoint <file|email.txt>`:
  - parse held checkpoint, verify signature
  - confirm repo history contains same size + root
  - on mismatch: report first diverging seq
- `ledger-verify payloads <repo-dir> --export <file>` (hash_only mode): hash exported payloads, match leaf hashes
- `ledger-verify inclusion --seq <n> --proof <file> --checkpoint <file>`
- Output: human report + `--json`
- Exit codes: 0 intact, 1 tampered, 2 error

## 14. Observability and Alerts

- Workers Logs structured events: `append`, `seal`, `push_ok`, `push_fail`, `witness_sent`, `witness_fail`, `token_issued`
- Metrics: pending unsealed count, seal latency, push failures, repo size
- Alerts: push failing > N times, unsealed backlog > threshold, witness email failures, signature failure
- Self-check alarm: periodically run verify logic on last checkpoint vs repo HEAD

## 15. Test Suite

- Shared test vectors: canonical JSON, leaf, node, roots, proofs, checkpoints, signed notes (TS + Go)
- DO unit tests (`@cloudflare/vitest-plugin`, renamed from vitest-pool-workers): append ordering, concurrent appends, alarm seal, idempotent push, witness scheduling
- Git push integration test against a real Artifacts repo
- CLI tests: intact repo, edited entry, deleted entry, reordered entries, forged checkpoint, rolled-back history, force-pushed history
- Load test: appends/sec per DO, seal time vs batch size

## 16. Tamper Demo

- Script: create entity, append 100 events, seal, email checkpoint
- Clone repo, edit one entry, recompute fake root, re-sign with attacker key, force-push
- Run `ledger-verify compare` with emailed checkpoint -> shows tampered seq
- Record terminal + email side by side

---

## Flows

### Write
App backend -> SDK `Append` -> `POST /v1/entities/:id/events` -> Worker HMAC check -> `env.LEDGER.idFromName(id)` -> `LedgerDO.append` -> SQLite insert + frontier update -> schedule alarm -> receipt -> SDK -> store receipt with source record

### Seal
`LedgerDO` alarm -> unsealed range -> root from frontier -> checkpoint -> sign ML-DSA-65 + Ed25519 -> JSONL + checkpoint files -> write token -> git push to Artifacts -> mark sealed -> save checkpoint row + head SHA -> reschedule alarm

### Witness
`LedgerDO` daily alarm -> latest checkpoint > last witnessed -> Email Service -> witness inbox -> (optional) external witness `add-checkpoint` with consistency proof -> store cosignatures -> update meta

### Audit
Admin -> `POST /v1/entities/:id/audit-token` -> read token + remote -> auditor `ledger-verify clone` -> `check` -> `compare` with witness-held checkpoint -> intact or first bad seq

### Inclusion check (single record)
App/end user -> `GET /proof/inclusion?seq&size` -> proof + checkpoint -> `ledger-verify inclusion` -> confirmed in signed tree

### Key rotation
Key tool -> new keypair -> Secrets Store -> push new pubkey to every repo `keys/` -> next checkpoint signed by old + new keys -> later checkpoints new key only -> `/.well-known/ledger-keys.json` updated

### Entity onboarding
App signup -> SDK `Init` -> `POST /init` -> `LedgerDO.init` -> provisioning creates repo + keys + checkpoint 0 -> witness email saved -> first checkpoint email
