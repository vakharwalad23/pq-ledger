# Connections

## Map

```
App backend --HTTPS/HMAC--> Ledger Worker --RPC--> LedgerDO --git push--> Artifacts repo
Admin ----HTTPS/bearer----> Ledger Worker --RPC--> LedgerDO _admin (token trail)
                            Ledger Worker --binding: read tokens--------> Artifacts repo
                                                   LedgerDO --Email Service--> Witness inbox
                                                   LedgerDO --HTTPS--> External witness
Auditor --ledger-verify (git clone, read token)--> Artifacts repo
```

## Edges

| From | To | Transport | Auth | Data | Failure behavior | Status |
|---|---|---|---|---|---|---|
| SDK | Worker | HTTPS JSON | HMAC `X-Ledger-Sig` + `X-Ledger-Ts` (see HTTP API) | event envelope -> receipt | 4xx no retry except 429; 429, 5xx and network errors retried (3 attempts, jittered backoff from 200 ms), re-signed, same body + `X-Request-Id`; last failure -> `LedgerClientError` / `*APIError` (`code`, status, request id) | built (S08 Worker, S09 SDKs) |
| Worker | LedgerDO | DO RPC, `getByName(entity_id)` | internal | event(s) or read args + request_id -> receipt(s) / proof | thrown error keeps `code` across RPC; Worker maps `code` to HTTP status (see Error map) | built (S08) |
| Worker | LedgerDO `_admin` | DO RPC `init(_admin, ADMIN_WITNESS_EMAIL)` + `append` | internal | `token_issued` / `token_revoked` entry (see Payloads) | `token_issued` record failure -> token revoked, error to caller; `token_revoked` record failure -> error, token stays revoked | built (S08) |
| Worker | Artifacts binding | binding | account | token service: get (never creates; missing -> `NOT_FOUND` 404), info (remote), createToken("read", ttl), listTokens, revokeToken(id) | `ArtifactsError` codes mapped (`NOT_FOUND` 404, `INVALID_TTL` 400, `UPSTREAM_UNAVAILABLE` 502, else 500) | built (S08) |
| Worker | Secrets Store | binding | account | `API_HMAC_SECRET`, `ADMIN_TOKEN` per authenticated request; `KEYS_JSON` per keys request | missing secret throws -> 500; empty -> `invalid_config` 500 (fail closed) | built (S08) |
| Worker | Rate Limiting | binding `ENTITY_RATE_LIMIT` | account | `limit({ key: entity_id })` per backend request after auth | `success: false` -> 429 `rate_limited` | built (S08) |
| LedgerDO | Artifacts | git smart HTTP `POST <remote>/git-receive-pack`, `report-status`, no side-band | `Authorization: Bearer <write token>`, 300s TTL | ref update `<head or 0*40> <new> refs/heads/main` + pack of new objects | HEAD re-read before each attempt: ours -> done, foreign -> `git_push_rejected` (no retry); non-2xx -> `git_push_http`, `ng` (reason text varies by server) -> `git_push_rejected`, thrown errors: retried, 3 attempts, 250/500 ms backoff, then last error thrown; same seal (or pending cosign) input -> same commit SHA | built (S06): `init` push and alarm seal push; cosign commit push (S14) |
| LedgerDO | Artifacts binding | binding | account | `init`: create (`ALREADY_EXISTS` -> get), revokeToken (creation token), info (remote), log (HEAD), readFile (`checkpoints/0`), createToken write 300s; seal: get (never creates), info, log, `readTree` for base trees, createToken write 300s; self-check: get, info, log (HEAD), readFile (`checkpoints/latest` at HEAD) | `ArtifactsError` codes pass through; missing tree -> `LedgerError` `missing_git_tree`; self-check errors -> fault `check_error` | built (S06; self-check S11) |
| LedgerDO | Secrets Store | binding | account | `KEYS_JSON` (keys.json), ML-DSA / Ed25519 private JWK | bad JSON / shape -> `invalid_config`; signer not active in keys.json -> `key_mismatch`; `init` fails / seal logs `seal_fail` and retries in 60 s; nothing pushed | built (S06): read per `init` that signs or verifies and per new seal (not on retries of a saved pending seal) |
| keygen | Secrets Store | `wrangler secrets-store secret create` (manual, interactive) | wrangler login | private JWK files | operator retries | built |
| LedgerDO | Email Service | `send_email` binding `EMAIL`, builder `send({ from: WITNESS_FROM, to, subject, text })` | account; sender must be in `allowed_sender_addresses` | witness email, alert email to `ALERT_EMAIL` (see Payloads) | daily job: `send()` rejection -> `witness_fail`, retried at the next daily run; `resendWitness`: thrown as `email_send_failed`; alert email rejection -> `alert_email_fail`, not retried (alert stays active); post-acceptance bounces not visible to the DO | built (S07; alerts S11) |
| LedgerDO | External witness | HTTPS `POST <url>/add-checkpoint` (C2SP tlog-witness), `fetch` with 10 s timeout | none; the witness trusts our Ed25519 checkpoint key for each entity origin | request: add-checkpoint body (see Payloads); 200 -> cosignature lines; 409 `text/x.tlog.size` -> witness's size | per witness, daily run: 409 -> one retry from the named size (if <= latest); other status, timeout, bad cosignature -> `cosign_fail`, retried at the next daily run; cosign commit push failure -> `cosig_push_fail`, `pending_cosign` retried at every alarm (60 s) | built (S14), off until `EXTERNAL_WITNESSES` lists a witness |
| Admin | Worker | HTTPS JSON | `Authorization: Bearer <ADMIN_TOKEN>` | audit token issue/list/revoke, status | 401 bad token; not rate limited | built (S08) |
| Tamper demo (attacker) | Artifacts | `wrangler artifacts repos issue-token --scope write --ttl 300` + `git push --force` (git CLI) | wrangler login (account access); write token as Bearer extraHeader via `GIT_CONFIG_*` env (same as clone) | forged tree, rewritten history from one seal | accepted (`forced update`); no token revoke in wrangler, TTL bounds it | built (S13), test only (`TestTamperDemo`) |
| ledger-verify | Artifacts | `git clone` over HTTPS (git CLI) | read token as `Authorization: Bearer <token>` via `GIT_CONFIG_*` env `http.extraHeader` (not argv, not saved in `.git/config`); token from `--token` or `LEDGER_VERIFY_TOKEN`; refused for non-https remotes | full repo -> local dir | unknown token -> 401, revoked or expired -> 403 `Invalid or expired token`; both fail at once (askpass and credential helpers disabled) -> `git_failed`, exit 2 | built (S10); prod 2026-11-29: Bearer read-token clone of a worker-written repo, check / compare / inclusion intact, revoked token -> 403 |

## Bindings (apps/ledger-worker/wrangler.jsonc)

Prod torn down 2026-11-29: no binding below has a live resource; Status = last deployed state.

| Binding | Type | Target | Status |
|---|---|---|---|
| observability | Workers Logs | `enabled: true` | deployed (S11, version `18b9c0b3`, 2026-11-29) |
| LEDGER | Durable Object | `LedgerDO`, SQLite, migration `v1` | deployed |
| ARTIFACTS | Artifacts | namespace `ledger` | deployed, namespace exists (0 repos) |
| ENTITY_RATE_LIMIT | Rate Limiting | `namespace_id` `1001`, simple 100 / 10 s | deployed (v0.2.0) |
| EMAIL | send_email | sender `ledger@dhruvvakharwala.dev` only | deployed |
| MLDSA_PRIVATE_KEY | Secrets Store | `default_secrets_store` / `MLDSA_PRIVATE_KEY` | deployed |
| ED25519_PRIVATE_KEY | Secrets Store | `default_secrets_store` / `ED25519_PRIVATE_KEY` | deployed |
| KEYS_JSON | Secrets Store | `default_secrets_store` / `KEYS_JSON` (keygen `keys/keys.json`) | deployed; prod secret created (v0.1.0) |
| API_HMAC_SECRET | Secrets Store | `default_secrets_store` / `API_HMAC_SECRET` | deployed |
| ADMIN_TOKEN | Secrets Store | `default_secrets_store` / `ADMIN_TOKEN` | deployed |
| vars | env vars | `ORIGIN_PREFIX`, `KEY_NAME`, `GIT_AUTHOR_EMAIL`, `SEAL_INTERVAL_MS`, `MAX_BATCH`, `WITNESS_EMAIL_HOUR` (0-23), `WITNESS_TZ` (IANA), `WITNESS_FROM`, `VERIFY_URL`, `ADMIN_WITNESS_EMAIL`, `PAYLOAD_MODE`, `EVENT_TYPES` (comma list, empty = any), `MAX_BATCH` (also the batch route cap), `ALERT_EMAIL`, `ALERT_SEAL_FAILS`, `ALERT_BACKLOG`, `SELF_CHECK_INTERVAL_MS`, `EXTERNAL_WITNESSES` (JSON list of `{ url, vkey }`, empty = off) | deployed, domain `dhruvvakharwala.dev`; `GIT_AUTHOR_EMAIL` added (S06), `WITNESS_FROM`, `VERIFY_URL` added (S07), `ADMIN_WITNESS_EMAIL` added (S08), all deployed with v0.2.0 (version `bc96d8a2`, 2026-11-29); `ALERT_*`, `SELF_CHECK_INTERVAL_MS` added (S11) and deployed (version `18b9c0b3`, 2026-11-29; `smoke-v020` and `_admin` status 200 after deploy); `EXTERNAL_WITNESSES` added (S14) and deployed empty with v1.0.0 (version `cd25427a`, 2026-11-29; `smoke-v020` and `_admin` status 200 after deploy); Worker returns 500 `invalid_config` if `ADMIN_WITNESS_EMAIL` is not an address or `MAX_BATCH` not a positive integer |

## Endpoints

| What | Value |
|---|---|
| API base | `https://ledger.dhruvvakharwala.dev` (custom domain; `workers_dev` off; torn down 2026-11-29) |
| Repo remote | `https://<account_id>.artifacts.cloudflare.net/git/ledger/<repo>.git` (confirmed; new repo has no commits) |

## HTTP API (v1)

Router: `apps/ledger-worker/src/http/router.ts`.

- Backend auth: `X-Ledger-Ts` = unix seconds (<= 12 digits), within 300 s of server time either way; `X-Ledger-Sig` = lowercase hex `HMAC-SHA256(API_HMAC_SECRET, ts + "\n" + METHOD + "\n" + path + query + "\n" + body bytes)`; path + query exactly as sent (e.g. `/v1/entities/e1/checkpoint?size=4`), empty body for GET
- Admin auth: `Authorization: Bearer <ADMIN_TOKEN>`
- Order: route (404/405 + `Allow`) -> entity_id charset (400) -> backend + `_admin` (400 `invalid_entity_id`) -> body <= 1 MiB (413) -> auth (401) -> rate limit, backend only (429) -> handler
- Every response: `X-Request-Id` (request header echoed if `[A-Za-z0-9._:-]{1,128}`, else a new UUID); `Cache-Control: no-store` except public routes (`public, max-age=300`)
- Error body: `{ error: <code>, message, request_id }`; 5xx omit `message`
- JSON bodies: empty body reads as `{}`; not JSON -> 400 `invalid_request`
- Query/path integers: decimal, no leading zeros, safe integer, else 400 `invalid_request`

| Method | Path | Auth | Request | Response | Status |
|---|---|---|---|---|---|
| POST | /v1/entities/:id/init | HMAC | `{ witness_email }` | 200 `InitResult` | built |
| POST | /v1/entities/:id/events | HMAC | envelope | 200 receipt (same receipt on `event_id` retry) | built |
| POST | /v1/entities/:id/events:batch | HMAC | `{ events: envelope[] }`, 1..`MAX_BATCH` | 200 `{ receipts }` (input order) | built |
| GET | /v1/entities/:id/receipts/:seq | HMAC | - | 200 receipt | built |
| GET | /v1/entities/:id/checkpoint | HMAC | `?size` (default latest) | 200 signed note, `text/plain` | built |
| GET | /v1/entities/:id/proof/inclusion | HMAC | `?seq&size` | 200 `InclusionProof` | built |
| GET | /v1/entities/:id/proof/consistency | HMAC | `?old&new` | 200 `ConsistencyProof` | built |
| PUT | /v1/entities/:id/witness | HMAC | `{ email }` | 204 | built |
| POST | /v1/entities/:id/witness:resend | HMAC | - | 200 `{ size }` | built |
| POST | /v1/entities/:id/audit-token | admin | `{ ttl? }` seconds, 1..604800, default 86400 | 200 `AuditToken` | built |
| GET | /v1/entities/:id/audit-tokens | admin | - | 200 `{ tokens: AuditTokenInfo[] }` (read tokens only) | built |
| DELETE | /v1/entities/:id/audit-tokens/:token_id | admin | - | 204; unknown token 404 | built |
| GET | /v1/entities/:id/status | admin | - | 200 `LedgerStatus` | built |
| GET | /.well-known/ledger-keys.json | public | - | 200 `KEYS_JSON` manifest (checked with `isKeysManifest`, else 500) | built |
| GET | /verify | public | - | 200 plain-text verify instructions (`VERIFY_URL`, linked from witness emails) | built |

Admin routes accept `_admin` (status, audit tokens for the admin repo).

SDK methods (`packages/sdk-ts` `LedgerClient`, `go/sdk` `Client`):

| Method | Route | Returns |
|---|---|---|
| init(entityId, witnessEmail) | POST /init | `InitResult` |
| append(entityId, event) | POST /events | `Receipt` |
| appendBatch(entityId, events) | POST /events:batch | `Receipt[]` |
| getCheckpoint(entityId) | GET /checkpoint (latest) | signed note text |
| getInclusionProof(entityId, seq, size) | GET /proof/inclusion | `InclusionProof` (Go `InclusionProofJSON`) |
| ResendWitness(entityId), Go only | POST /witness:resend | emailed checkpoint size |

- Config: base URL, `API_HMAC_SECRET`, payload mode (`full` default, `hash_only`), max attempts (3), per-attempt timeout 10 s (TS `timeoutMs`, Go `http.Client`), TS `fetch` injectable (service binding, tests)
- SDK error codes besides Worker codes: `invalid_config` (Go `ErrInvalidConfig`), `network_error` (no response, status null/0), `unexpected_response` (non-JSON error body or wrong response shape; both SDKs reject a 2xx body missing a required field or with it null: `InitResult` repo/size/head_sha, receipt entity_id/seq/leaf_hash/received_at/prev_size (also each batch receipt), inclusion proof entity_id/seq/size/leaf_hash/proof, Go resend size; extra fields accepted)
- App stores the receipt (`seq`, `leaf_hash`) next to its source record

## ledger-verify CLI (`go/cmd/ledger-verify`)

| Command | Input | Checks |
|---|---|---|
| `clone <remote> [dir] --token <t>` | audit-token `remote` + `token` (or `LEDGER_VERIFY_TOKEN`) | git clone, report HEAD `commit_sha`; dir defaults to the remote's last path segment without `.git` |
| `check <repo-dir> [--keys <f>] [--witness <vkey>]...` | cloned repo | keys.json parse, `.pub` = active keys, checkpoint files (name = size, same origin, `latest` = largest, `checkpoints/0` present), every checkpoint signed by an ML-DSA-65 and an Ed25519 trusted key, entries replay (files by seq range, no gap/duplicate, `leafHash(canonicalJson(event)) == leaf_hash` when `event` present), root at every checkpoint size, latest size = entry count, no unexpected files under `entries/` or `checkpoints/`; `checkpoints/<size>.cosig` only next to `checkpoints/<size>`, lines well-formed, lines from a `--witness` key verify over that checkpoint, each `--witness` has >= 1 valid cosig |
| `compare <repo-dir> --checkpoint <f> [--keys <f>]` | held signed note or saved witness email text (CRLF ok; raw MIME not decoded) | `check` + held note verifies (same hybrid rule), same origin, repo root at held size = held root |
| `payloads <repo-dir> --export <f> [--keys <f>]` | JSONL, one `{"seq": n, "event": <envelope, data in clear>}` per line | `check` + `data` -> `{"sha256": DataHash(data)}`, leaf of the rebuilt envelope = repo leaf at seq |
| `inclusion --seq <n> --proof <f> --checkpoint <f> --keys <f> [--leaf-hash <b64>]` | `GET /proof/inclusion` body + `GET /checkpoint?size` note + keys.json (e.g. `/.well-known/ledger-keys.json`) | note verifies, proof seq = `--seq`, proof size = checkpoint size, origin ends `/<entity_id>`, RFC 9162 inclusion, `--leaf-hash` (stored receipt) = proof `leaf_hash` |

- Flags may follow positionals; `--json` prints the report as JSON on stdout; human report otherwise; errors on stderr
- Trust: `--keys` replaces the repo's `keys/keys.json` as the trusted key set; default trusts every key ever listed in the repo
- `--witness <vkey>` (check, compare, payloads; repeatable): external witness key, type `0x04` (Ed25519 cosignature) or `0x06` (ML-DSA-44); a log key -> exit 2 `invalid_keys`; cosig lines from unpinned keys are ignored
- Exit codes: 0 intact (or cloned), 1 tampered (any finding), 2 error (`error_code`: `invalid_args`, `read_failed`, `invalid_keys`, `invalid_checkpoint`, `invalid_proof`, `invalid_export`, `git_failed`, `internal_error`)
- Report JSON: `command`, `result` (`intact`/`tampered`/`error`/`cloned`), `repo`, `remote`, `commit_sha`, `origin`, `size` (latest checkpoint size; inclusion: checkpoint size), `checkpoints`, `first_bad_seq` (lowest seq not proven intact), `findings[]` (`code`, `seq`, `to_seq`, `path`, `message`), `cosigned[]` (`witness`, `size`: latest size each `--witness` cosigned), `held` (`size`, `root`, `signed_by`, `match`), `payloads_checked`, `seq`, `leaf_hash`, `error_code`, `error`; empty fields omitted, `findings` always present
- Finding codes: `unexpected_file`, `pub_mismatch`, `missing_checkpoint`, `bad_checkpoint`, `size_mismatch`, `origin_mismatch`, `latest_mismatch`, `seq_gap`, `seq_duplicate`, `bad_entry`, `leaf_mismatch`, `root_mismatch`, `missing_entries`, `unsealed_entries`, `held_beyond_repo`, `held_mismatch`, `payload_mismatch`, `payload_missing`, `proof_mismatch`, `bad_cosig`, `missing_cosig`
- Checkpoint findings (and `bad_cosig`) cover `[previous checkpoint size, size-1]`; `held_mismatch` covers `[largest repo checkpoint signed by the held note's keys whose root still matches, held size-1]`
- Logs: JSON lines on stderr (see `docs/observability.md`)

## Error map (`http/errors.ts`)

| Status | Codes |
|---|---|
| 400 | `invalid_request`, `invalid_event`, `invalid_entity_id`, `invalid_email`, `invalid_range`, `INVALID_TTL` |
| 401 | `unauthorized` |
| 404 | `not_found`, `NOT_FOUND` |
| 405 | `method_not_allowed` |
| 409 | `entity_mismatch`, `event_id_conflict` |
| 413 | `payload_too_large` |
| 429 | `rate_limited` |
| 502 | `email_send_failed`, `git_push_http`, `git_push_rejected`, `UPSTREAM_UNAVAILABLE` |
| 500 | anything else (`invalid_config`, `key_mismatch`, `corrupt_state`, unknown) |

## LedgerDO RPC

Every method takes `requestId` last (logged as `request_id`). `init`, `append`, `appendBatch` are async (alarm scheduling); callers always get a promise. `alarm()` is runtime-invoked, never by RPC.

| Method | Input | Output | Errors | Status |
|---|---|---|---|---|
| init | entityId, witnessEmail, requestId | `InitResult` | `invalid_entity_id`, `invalid_email`, `entity_mismatch`, `invalid_config`, `key_mismatch`, `git_push_rejected`, `git_push_http`, `corrupt_state`, `ArtifactsError` codes | built (async) |
| append | event, requestId | `Receipt` | `invalid_event`, `entity_mismatch`, `event_id_conflict` | built; schedules the seal alarm once a repo is recorded |
| appendBatch | event[], requestId | `Receipt[]` (input order) | same as append; empty batch -> `invalid_event`; any error rolls back the batch | built |
| getReceipt | seq, requestId | `Receipt` as first issued | `not_found` | built |
| getCheckpoint | size or null (latest), requestId | signed note text | `not_found` (no checkpoint at that size, or none before `init`) | built |
| getInclusionProof | seq, size, requestId | `InclusionProof` | `not_found` (empty ledger), `invalid_range` (seq >= size or size > tree size) | built |
| getConsistencyProof | oldSize, newSize, requestId | `ConsistencyProof` | `not_found` (empty ledger), `invalid_range` (old > new or new > tree size) | built |
| setWitnessEmail | email, requestId | void | `invalid_email`, `not_found` (before `init`) | built; new address clears `last_witness_*`, sets `witness_due_at` if unset, schedules the alarm |
| resendWitness | requestId | `{ size }` (checkpoint emailed) | `not_found` (before `init`), `email_send_failed` | built; sends now, records `last_witness_*`, no retry |
| status | requestId | `LedgerStatus` | - | built |

- Proof sizes are any size <= tree size; signed checkpoint sizes are 0 and every seal size
- Error codes: `LedgerError` (`apps/ledger-worker/src/core/errors.ts`) or `CryptoError` from crypto-ts; `invalid_config` if `PAYLOAD_MODE` is not `full`/`hash_only`, `WITNESS_EMAIL_HOUR` is not 0-23, `WITNESS_TZ` is not an IANA zone, or `SEAL_INTERVAL_MS` / `MAX_BATCH` / `ALERT_SEAL_FAILS` / `ALERT_BACKLOG` / `SELF_CHECK_INTERVAL_MS` is not a positive integer (DO construction)

## Payloads

- SDK `hash_only` envelope: `data` replaced by `{ "sha256": dataHash(data) }`, `dataHash` = std base64 `SHA-256(UTF-8(canonicalJson(data)))` (crypto-ts `dataHash`, Go `DataHash`); no `data` -> none sent; leaf = hash of the envelope as sent
- Envelope (`checkEnvelope`, `core/envelope.ts`): required `event_id` (non-empty string), `type` (non-empty string, in `EVENT_TYPES` if set), `entity_id` (= path `:id`), `ts` (unix ms, safe integer >= 0); optional `actor`, `ip`, `device` (strings), `data` (any JSON); any other field -> 400 `invalid_event`
- `AuditToken` (`service/tokens.ts`): `remote`, `token` (plaintext, only in this response), `token_id`, `expires_at` (ISO 8601)
- `AuditTokenInfo`: `token_id`, `state` (`active`/`expired`/`revoked`), `created_at`, `expires_at`
- Admin ledger entry (`_admin`, envelope shape): `event_id` `<type>:<token_id>`, `entity_id` `_admin`, `type` `token_issued`/`token_revoked`, `ts` unix ms, `actor` `admin`, `data` `{ entity_id, token_id }` + issued: `scope` `read`, `ttl`, `expires_at`; never the plaintext token
- LedgerDO event input (`LedgerEvent`, `apps/ledger-worker/src/core/event.ts`): JSON object, non-empty string `event_id`, `entity_id` matching `[A-Za-z0-9._-]+`, JCS-canonicalizable (finite numbers, no lone surrogates)
- `init` input: `entity_id` as above (`invalid_entity_id`); `witness_email` `local@domain.tld` shape, <= 254 chars (`invalid_email`)
- `InitResult` (crypto-ts `contract.ts`, `go/crypto/contract.go`): `repo` (`entity-<entity_id>`), `size` (latest checkpoint size), `head_sha` (current repo HEAD)
- Seal commit (`pushSeal`, `core/repo-files.ts`): files `entries/YYYY/MM/DD/<fromSeq>-<toSeq>.jsonl` (UTC day of `sealedAt`), `checkpoints/<toSeq+1>`, `checkpoints/latest` (same signed note); parent = `head_sha`; message `seal <fromSeq>-<toSeq> size=<size> root=<b64>`; author/committer `ledger-bot <GIT_AUTHOR_EMAIL>` at `sealedAt` (whole seconds); alarm passes the saved pending seal
- Entries JSONL line (`entriesFile`, `core/repo-files.ts`): `canonicalJson({ event?, leaf_hash, received_at, seq })` + `\n`, ordered by seq; `event` = stored canonical event (`full` mode only), so `leafHash(UTF-8(canonicalJson(event))) == leaf_hash`; `leaf_hash` std base64, `received_at` unix ms
- `LedgerStatus` (`service/ledger.ts`): `entity_id` (null before first write), `size`, `sealed_size`, `pending` (= size - sealed_size, counts entries before `init` too), `repo`, `head_sha` (null before `init`), `last_witness_size`, `last_witness_at` (unix ms; null until a witness email is sent to the current address)
- Witness email (`witnessMessage`, `core/witness-email.ts`): plain text from `WITNESS_FROM` to `witness_email`; subject `Your ledger checkpoint: <size> entries`; body = entity, entry count, root (std base64), the signed note unchanged, 3 verify steps (`ledger-verify clone`, `ledger-verify compare --checkpoint`), `Instructions: <VERIFY_URL>`
- Alert email (`alertMessage`, `core/alerts.ts`): plain text from `WITNESS_FROM` to `ALERT_EMAIL`, one per alarm run that raises alerts; subject `Ledger alert: <entity_id> <alert, ...>`; body = one line per raised alert with its detail (streak, backlog, faults), pointer to `alert_raised` logs
- Initial repo commit: `README.md`, `keys/ledger-mldsa65.pub`, `keys/ledger-ed25519.pub` (active vkey per alg + `\n`), `keys/keys.json` (manifest, 2-space JSON + `\n`), `checkpoints/0` = `checkpoints/latest` (signed empty checkpoint, origin `ORIGIN_PREFIX + entity_id`, root `SHA-256("")`); no parents; message `init <entity_id> size=0 root=<b64>`; author/committer `ledger-bot <GIT_AUTHOR_EMAIL>`; branch `main`
- Leaf: `leafHash(UTF-8(canonicalJson(event)))` over the whole event as received; `full` mode stores that canonical JSON as `payload`, `hash_only` stores none
- `InclusionProof` (crypto-ts `contract.ts`; Go `InclusionProofJSON`): `entity_id`, `seq`, `size`, `leaf_hash`, `proof` (RFC 9162 audit path, std base64, leaf side first)
- `ConsistencyProof` (crypto-ts `contract.ts`; Go `ConsistencyProofJSON`): `entity_id`, `old_size`, `new_size`, `proof` (RFC 9162, std base64)
- add-checkpoint request (`addCheckpointBody`, `core/witness-protocol.ts`): `old <size>\n`, one std base64 consistency proof hash per line (from `old` to the checkpoint size; none when `old` is 0 or equal), `\n`, the signed checkpoint note as stored (ML-DSA-65 + Ed25519 lines; witnesses ignore keys they do not trust); `old` = size the witness last cosigned (`cosigned_sizes` meta, else 0)
- add-checkpoint reply: 200 body = signature lines; only the line whose name + key id match the configured vkey is kept, and it must verify; 409 needs `Content-Type: text/x.tlog.size` and body `<decimal>\n`, else treated as a rejection
- `EXTERNAL_WITNESSES` (`parseExternalWitnesses`, `config.ts`): JSON array of `{ "url": "https://<submission prefix>", "vkey": "<name>+<id>+<base64(0x04 or 0x06 || key)>" }`; name = vkey name, unique; trailing `/` dropped; key import errors surface per run as `cosign_fail`
- Cosign commit (`pushPendingCosign`, `service/cosign.ts`): one file `checkpoints/<size>.cosig`; parent = `head_sha`; message `cosign size=<size> witnesses=<name,...>` (witnesses new in this commit); author/committer `ledger-bot <GIT_AUTHOR_EMAIL>` at the pending cosign's `at`
- `.cosig` file (`cosigFile`, `core/repo-files.ts`): C2SP signature lines, one per witness name, sorted by name, each `\n`-terminated; a re-cosign of the same size replaces that witness's line; `checkpoints/<size>` text + `\n` + file = a note verifiable with witness keys
- Cosignature (C2SP tlog-cosignature): signature field = key id[4] || timestamp (uint64 BE, unix s, <= 2^63-1) || signature; Ed25519 (`0x04`) signs `cosignature/v1\ntime <ts>\n` + the whole checkpoint text (extensions included); ML-DSA-44 (`0x06`, empty context) signs `"subtree/v1\n\0"` || u8 len || name || u64 ts || u8 len || origin || u64 0 || u64 size || root (big-endian), extensions not covered; key id = `SHA-256(name || 0x0A || type || public key)[:4]` (Ed25519 key 32 bytes, ML-DSA-44 1312)
- Receipt (`Receipt` in `packages/crypto-ts/src/contract.ts`, `go/crypto/contract.go`): `entity_id` string, `seq` 0-based leaf index, `leaf_hash` std base64, `received_at` unix ms, `prev_size` latest signed checkpoint size when accepted
- Hashes in JSON: standard padded base64 (same as checkpoint root); shared vectors use hex
- Merkle (RFC 9162): leaf `SHA-256(0x00 || bytes)`, node `SHA-256(0x01 || l || r)`, empty root `SHA-256("")`
- Checkpoint body (C2SP tlog-checkpoint): `<origin>\n<size>\n<base64 root>\n` + optional `<extension>\n` lines; size decimal, no leading zeros, <= 2^53-1; root 32 bytes; every line non-empty, no control characters
- Signed note (C2SP signed-note): `<text>` (ends in `\n`) + `\n` + one line per signature: U+2014 em dash, space, `<name> <base64(key id[4] || signature)>\n`; signed message = text bytes; ML-DSA-65 empty context; max 100 signatures
- Shared TS/Go vectors: `testdata/vectors/{canonical-json,merkle,checkpoint,signed-note,cosignature}.json`, consumed by `packages/crypto-ts` and `go/crypto` tests; `sdk.json`: `request_sig` (sdk-ts, go/sdk, worker `checkHmac`) + `data_hash` (crypto-ts, go/crypto); `signed-note.json` `jwk` = test-only private JWKs + vkeys (signer key id must match vkey); `repo.json` = entity repo written by worker `core/repo-files.ts` (origin, path -> content, 3 checkpoints, full + hash_only entries) + `payloads` export, pinned by `repo-vector.test.ts` (regenerate with `UPDATE_VECTORS=1`), read by ledger-verify tests; `cosignature.json` = one checkpoint (with an extension line) cosigned by an Ed25519 and an ML-DSA-44 witness, signed by transparency-dev/formats (regenerate with `UPDATE_VECTORS=1 go test -run TestCosignature ./crypto` in `go/`)
- crypto errors: TS `CryptoError.code` and Go sentinel `Err*` share texts (`invalid_json`, `invalid_encoding`, `invalid_hash`, `invalid_range`, `invalid_checkpoint`, `invalid_note`, `invalid_signature`, `invalid_key`)
- Go JWK signer input: Web Crypto private JWK; ML-DSA-65 `{kty: AKP, alg: ML-DSA-65, pub, priv}` (`priv` = 32-byte seed), Ed25519 `{kty: OKP, crv: Ed25519, x, d}`
- Verifier key (`keys/ledger-*.pub`, one line): `<name>+<hex key id>+<base64(sig type || public key)>`; base64 may contain `+`, split on the first two only
- Sig type: Ed25519 `0x01`; ML-DSA-65 `0xff || "ML-DSA-65"` (no C2SP byte assigned)
- Key ID: `SHA-256(name || 0x0A || sig type || public key)[:4]`
- `keys/keys.json`: `{ version: 1, keys: [{ name, alg, key_id, vkey, created_at, valid_from }] }`, append-only, last entry per `alg` is active; `.pub` files hold the active key
- `rotation.json` (keygen output only): `{ rotated_at, changes: [{ alg, from_key_id, to_key_id }] }`
