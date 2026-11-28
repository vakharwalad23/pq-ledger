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
| Worker | LedgerDO | DO RPC | internal | event, entity_id, request_id | error mapped to HTTP | (planned) |
| LedgerDO | Artifacts | git smart HTTP push | write token, 300s TTL | commit: JSONL + checkpoint | retry/backoff, idempotent on toSeq | (planned) |
| LedgerDO | Artifacts binding | binding | account | create repo, tokens, head read | surfaced as LedgerError | (planned) |
| LedgerDO | Secrets Store | binding | account | ML-DSA / Ed25519 JWK | seal aborts, alert | (planned) |
| keygen | Secrets Store | `wrangler secrets-store secret create` (manual, interactive) | wrangler login | private JWK files | operator retries | built |
| LedgerDO | Email Service | binding | account | signed checkpoint text | retry next day | (planned) |
| LedgerDO | External witness | HTTPS | witness key | checkpoint + consistency proof -> cosig | skip, log | (planned) |
| Admin | Worker | HTTPS | `ADMIN_TOKEN` bearer | audit token request | 401/403 | (planned) |
| ledger-verify | Artifacts | git clone HTTPS | read token | full repo | exit 2 | (planned) |

## Bindings (apps/ledger-worker/wrangler.jsonc)

| Binding | Type | Target | Status |
|---|---|---|---|
| LEDGER | Durable Object | `LedgerDO`, SQLite, migration `v1` | deployed |
| ARTIFACTS | Artifacts | namespace `ledger` | deployed, namespace exists (0 repos) |
| EMAIL | send_email | sender `ledger@dhruvvakharwala.dev` only | deployed |
| MLDSA_PRIVATE_KEY | Secrets Store | `default_secrets_store` / `MLDSA_PRIVATE_KEY` | deployed |
| ED25519_PRIVATE_KEY | Secrets Store | `default_secrets_store` / `ED25519_PRIVATE_KEY` | deployed |
| API_HMAC_SECRET | Secrets Store | `default_secrets_store` / `API_HMAC_SECRET` | deployed |
| ADMIN_TOKEN | Secrets Store | `default_secrets_store` / `ADMIN_TOKEN` | deployed |
| vars | env vars | `ORIGIN_PREFIX`, `KEY_NAME`, `SEAL_INTERVAL_MS`, `MAX_BATCH`, `WITNESS_EMAIL_HOUR`, `WITNESS_TZ`, `PAYLOAD_MODE`, `EVENT_TYPES` | deployed, domain `dhruvvakharwala.dev` |

## Endpoints

| What | Value |
|---|---|
| API base | `https://ledger.dhruvvakharwala.dev` (custom domain; `workers_dev` off) |
| Repo remote | `https://<account_id>.artifacts.cloudflare.net/git/ledger/<repo>.git` |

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

## LedgerDO RPC

| Method | Input | Output | Status |
|---|---|---|---|
| init | entity_id, witness_email | repo info | (planned) |
| append | event | receipt | (planned) |
| appendBatch | event[] | receipt[] | (planned) |
| getReceipt | seq | receipt | (planned) |
| getCheckpoint | size? | signed note | (planned) |
| getInclusionProof | seq, size | proof | (planned) |
| getConsistencyProof | old, new | proof | (planned) |
| setWitnessEmail | email | ok | (planned) |
| issueAuditToken | ttl | token | (planned) |
| status | - | status | (planned) |

## Payloads

- Envelope: `event_id`, `type`, `entity_id`, `ts`, `actor`, `ip`, `device`, `data`
- Receipt: `entity_id`, `seq`, `leaf_hash`, `received_at`, `prev_size`
- Checkpoint: C2SP tlog-checkpoint body + signed-note signature lines
- Verifier key (`keys/ledger-*.pub`, one line): `<name>+<hex key id>+<base64(sig type || public key)>`; base64 may contain `+`, split on the first two only
- Sig type: Ed25519 `0x01`; ML-DSA-65 `0xff || "ML-DSA-65"` (no C2SP byte assigned)
- Key ID: `SHA-256(name || 0x0A || sig type || public key)[:4]`
- `keys/keys.json`: `{ version: 1, keys: [{ name, alg, key_id, vkey, created_at, valid_from }] }`, append-only, last entry per `alg` is active; `.pub` files hold the active key
- `rotation.json` (keygen output only): `{ rotated_at, changes: [{ alg, from_key_id, to_key_id }] }`
