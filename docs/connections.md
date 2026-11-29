# Connections

## Map

```
App backend --HTTPS/HMAC--> Ledger Worker --RPC--> LedgerDO --git push--> Artifacts repo
                                                     |                         ^
                                                     +--Email Service--> Witness inbox
                                                     +--HTTPS--> External witness
Auditor --ledger-verify (git clone, read token)--> Artifacts repo
```

## Edges

| From | To | Transport | Auth | Data | Failure behavior | Status |
|---|---|---|---|---|---|---|
| SDK | Worker | HTTPS JSON | HMAC `X-Ledger-Sig` + `X-Ledger-Ts` | event envelope -> receipt | retry with `event_id` idempotency | (planned) |
| Worker | LedgerDO | DO RPC, `idFromName(entity_id)` | internal | event(s) or read args + request_id -> receipt(s) / proof | thrown error keeps `code` across RPC; worker maps to HTTP (planned) | DO side built (S05); worker calls (planned) |
| LedgerDO | Artifacts | git smart HTTP `POST <remote>/git-receive-pack`, `report-status`, no side-band | `Authorization: Bearer <write token>`, 300s TTL | ref update `<head or 0*40> <new> refs/heads/main` + pack of new objects | HEAD re-read before each attempt: ours -> done, foreign -> `git_push_rejected` (no retry); non-2xx -> `git_push_http`, `ng` (reason text varies by server) -> `git_push_rejected`, thrown errors: retried, 3 attempts, 250/500 ms backoff, then last error thrown; same seal input -> same commit SHA | built (S06): `init` push and alarm seal push |
| LedgerDO | Artifacts binding | binding | account | `init`: create (`ALREADY_EXISTS` -> get), revokeToken (creation token), info (remote), log (HEAD), readFile (`checkpoints/0`), createToken write 300s; seal: get (never creates), info, log, `readTree` for base trees, createToken write 300s | `ArtifactsError` codes pass through; missing tree -> `LedgerError` `missing_git_tree` | built (S06) |
| LedgerDO | Secrets Store | binding | account | `KEYS_JSON` (keys.json), ML-DSA / Ed25519 private JWK | bad JSON / shape -> `invalid_config`; signer not active in keys.json -> `key_mismatch`; `init` fails / seal logs `seal_fail` and retries in 60 s; nothing pushed | built (S06): read per `init` that signs or verifies and per new seal (not on retries of a saved pending seal) |
| keygen | Secrets Store | `wrangler secrets-store secret create` (manual, interactive) | wrangler login | private JWK files | operator retries | built |
| LedgerDO | Email Service | `send_email` binding `EMAIL`, builder `send({ from: WITNESS_FROM, to, subject, text })` | account; sender must be in `allowed_sender_addresses` | witness email (see Payloads) | daily job: `send()` rejection -> `witness_fail`, retried at the next daily run; `resendWitness`: thrown as `email_send_failed`; post-acceptance bounces not visible to the DO | built (S07) |
| LedgerDO | External witness | HTTPS | witness key | checkpoint + consistency proof -> cosig | skip, log | (planned) |
| Admin | Worker | HTTPS | `ADMIN_TOKEN` bearer | audit token request | 401/403 | (planned) |
| ledger-verify | Artifacts | git clone HTTPS | read token as `Authorization: Bearer` (`git -c http.extraHeader=...`) or Basic `x:<token>` | full repo | exit 2 | (planned) |

## Bindings (apps/ledger-worker/wrangler.jsonc)

| Binding | Type | Target | Status |
|---|---|---|---|
| LEDGER | Durable Object | `LedgerDO`, SQLite, migration `v1` | deployed |
| ARTIFACTS | Artifacts | namespace `ledger` | deployed, namespace exists (0 repos) |
| EMAIL | send_email | sender `ledger@dhruvvakharwala.dev` only | deployed |
| MLDSA_PRIVATE_KEY | Secrets Store | `default_secrets_store` / `MLDSA_PRIVATE_KEY` | deployed |
| ED25519_PRIVATE_KEY | Secrets Store | `default_secrets_store` / `ED25519_PRIVATE_KEY` | deployed |
| KEYS_JSON | Secrets Store | `default_secrets_store` / `KEYS_JSON` (keygen `keys/keys.json`) | binding added (S06); prod secret not created, not deployed |
| API_HMAC_SECRET | Secrets Store | `default_secrets_store` / `API_HMAC_SECRET` | deployed |
| ADMIN_TOKEN | Secrets Store | `default_secrets_store` / `ADMIN_TOKEN` | deployed |
| vars | env vars | `ORIGIN_PREFIX`, `KEY_NAME`, `GIT_AUTHOR_EMAIL`, `SEAL_INTERVAL_MS`, `MAX_BATCH`, `WITNESS_EMAIL_HOUR` (0-23), `WITNESS_TZ` (IANA), `WITNESS_FROM`, `VERIFY_URL`, `PAYLOAD_MODE`, `EVENT_TYPES` | deployed, domain `dhruvvakharwala.dev`; `GIT_AUTHOR_EMAIL` added (S06), `WITNESS_FROM`, `VERIFY_URL` added (S07), not deployed |

## Endpoints

| What | Value |
|---|---|
| API base | `https://ledger.dhruvvakharwala.dev` (custom domain; `workers_dev` off) |
| Repo remote | `https://<account_id>.artifacts.cloudflare.net/git/ledger/<repo>.git` (confirmed; new repo has no commits) |

## HTTP API (v1)

Every path currently returns `404 {"error":"not_found"}` until routes are built.

| Method | Path | Auth | Request | Response | Status |
|---|---|---|---|---|---|
| POST | /v1/entities/:id/init | HMAC | `{ witness_email }` | `{ repo, size }` | (planned) |
| POST | /v1/entities/:id/events | HMAC | envelope | receipt | (planned) |
| POST | /v1/entities/:id/events:batch | HMAC | envelope[] | receipt[] | (planned) |
| GET | /v1/entities/:id/receipts/:seq | HMAC | - | receipt | (planned) |
| GET | /v1/entities/:id/checkpoint | HMAC | `?size` | signed note | (planned) |
| GET | /v1/entities/:id/proof/inclusion | HMAC | `?seq&size` | proof | (planned) |
| GET | /v1/entities/:id/proof/consistency | HMAC | `?old&new` | proof | (planned) |
| PUT | /v1/entities/:id/witness | HMAC | `{ email }` | ok | (planned) |
| POST | /v1/entities/:id/witness:resend | HMAC | - | ok | (planned) |
| POST | /v1/entities/:id/audit-token | admin | `{ ttl }` | `{ remote, token, expiresAt }` | (planned) |
| GET | /v1/entities/:id/status | admin | - | status | (planned) |
| GET | /.well-known/ledger-keys.json | public | - | keys | (planned) |
| GET | /verify | public | - | plain-text verify instructions (`VERIFY_URL`, linked from witness emails) | (planned, S08) |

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
| issueAuditToken | ttl | token | - | (planned) |
| status | requestId | `LedgerStatus` | - | built |

- Proof sizes are any size <= tree size; signed checkpoint sizes are 0 and every seal size
- Error codes: `LedgerError` (`apps/ledger-worker/src/core/errors.ts`) or `CryptoError` from crypto-ts; `invalid_config` if `PAYLOAD_MODE` is not `full`/`hash_only`, `WITNESS_EMAIL_HOUR` is not 0-23 or `WITNESS_TZ` is not an IANA zone (DO construction)

## Payloads

- Envelope: `event_id`, `type`, `entity_id`, `ts`, `actor`, `ip`, `device`, `data` (field validation in Worker, planned)
- LedgerDO event input (`LedgerEvent`, `apps/ledger-worker/src/core/event.ts`): JSON object, non-empty string `event_id`, `entity_id` matching `[A-Za-z0-9._-]+`, JCS-canonicalizable (finite numbers, no lone surrogates)
- `init` input: `entity_id` as above (`invalid_entity_id`); `witness_email` `local@domain.tld` shape, <= 254 chars (`invalid_email`)
- `InitResult` (`apps/ledger-worker/src/service/provision.ts`): `repo` (`entity-<entity_id>`), `size` (latest checkpoint size), `head_sha` (current repo HEAD)
- Seal commit (`pushSeal`, `core/repo-files.ts`): files `entries/YYYY/MM/DD/<fromSeq>-<toSeq>.jsonl` (UTC day of `sealedAt`), `checkpoints/<toSeq+1>`, `checkpoints/latest` (same signed note); parent = `head_sha`; message `seal <fromSeq>-<toSeq> size=<size> root=<b64>`; author/committer `ledger-bot <GIT_AUTHOR_EMAIL>` at `sealedAt` (whole seconds); alarm passes the saved pending seal
- Entries JSONL line (`entriesFile`, `core/repo-files.ts`): `canonicalJson({ event?, leaf_hash, received_at, seq })` + `\n`, ordered by seq; `event` = stored canonical event (`full` mode only), so `leafHash(UTF-8(canonicalJson(event))) == leaf_hash`; `leaf_hash` std base64, `received_at` unix ms
- `LedgerStatus` (`service/ledger.ts`): `entity_id` (null before first write), `size`, `sealed_size`, `pending` (= size - sealed_size, counts entries before `init` too), `repo`, `head_sha` (null before `init`), `last_witness_size`, `last_witness_at` (unix ms; null until a witness email is sent to the current address)
- Witness email (`witnessMessage`, `core/witness-email.ts`): plain text from `WITNESS_FROM` to `witness_email`; subject `Your ledger checkpoint: <size> entries`; body = entity, entry count, root (std base64), the signed note unchanged, 3 verify steps (`ledger-verify clone`, `ledger-verify compare --checkpoint`), `Instructions: <VERIFY_URL>`
- Initial repo commit: `README.md`, `keys/ledger-mldsa65.pub`, `keys/ledger-ed25519.pub` (active vkey per alg + `\n`), `keys/keys.json` (manifest, 2-space JSON + `\n`), `checkpoints/0` = `checkpoints/latest` (signed empty checkpoint, origin `ORIGIN_PREFIX + entity_id`, root `SHA-256("")`); no parents; message `init <entity_id> size=0 root=<b64>`; author/committer `ledger-bot <GIT_AUTHOR_EMAIL>`; branch `main`
- Leaf: `leafHash(UTF-8(canonicalJson(event)))` over the whole event as received; `full` mode stores that canonical JSON as `payload`, `hash_only` stores none
- `InclusionProof` (crypto-ts `contract.ts`): `entity_id`, `seq`, `size`, `leaf_hash`, `proof` (RFC 9162 audit path, std base64, leaf side first)
- `ConsistencyProof` (crypto-ts `contract.ts`): `entity_id`, `old_size`, `new_size`, `proof` (RFC 9162, std base64); Go types (planned, S10)
- Receipt (`Receipt` in `packages/crypto-ts/src/contract.ts`, `go/crypto/contract.go`): `entity_id` string, `seq` 0-based leaf index, `leaf_hash` std base64, `received_at` unix ms, `prev_size` latest signed checkpoint size when accepted
- Hashes in JSON: standard padded base64 (same as checkpoint root); shared vectors use hex
- Merkle (RFC 9162): leaf `SHA-256(0x00 || bytes)`, node `SHA-256(0x01 || l || r)`, empty root `SHA-256("")`
- Checkpoint body (C2SP tlog-checkpoint): `<origin>\n<size>\n<base64 root>\n` + optional `<extension>\n` lines; size decimal, no leading zeros, <= 2^53-1; root 32 bytes; every line non-empty, no control characters
- Signed note (C2SP signed-note): `<text>` (ends in `\n`) + `\n` + one line per signature: U+2014 em dash, space, `<name> <base64(key id[4] || signature)>\n`; signed message = text bytes; ML-DSA-65 empty context; max 100 signatures
- Shared TS/Go vectors: `testdata/vectors/{canonical-json,merkle,checkpoint,signed-note}.json`, consumed by `packages/crypto-ts` and `go/crypto` tests; `signed-note.json` `jwk` = test-only private JWKs + vkeys (signer key id must match vkey)
- crypto errors: TS `CryptoError.code` and Go sentinel `Err*` share texts (`invalid_json`, `invalid_encoding`, `invalid_hash`, `invalid_range`, `invalid_checkpoint`, `invalid_note`, `invalid_signature`, `invalid_key`)
- Go JWK signer input: Web Crypto private JWK; ML-DSA-65 `{kty: AKP, alg: ML-DSA-65, pub, priv}` (`priv` = 32-byte seed), Ed25519 `{kty: OKP, crv: Ed25519, x, d}`
- Verifier key (`keys/ledger-*.pub`, one line): `<name>+<hex key id>+<base64(sig type || public key)>`; base64 may contain `+`, split on the first two only
- Sig type: Ed25519 `0x01`; ML-DSA-65 `0xff || "ML-DSA-65"` (no C2SP byte assigned)
- Key ID: `SHA-256(name || 0x0A || sig type || public key)[:4]`
- `keys/keys.json`: `{ version: 1, keys: [{ name, alg, key_id, vkey, created_at, valid_from }] }`, append-only, last entry per `alg` is active; `.pub` files hold the active key
- `rotation.json` (keygen output only): `{ rotated_at, changes: [{ alg, from_key_id, to_key_id }] }`
