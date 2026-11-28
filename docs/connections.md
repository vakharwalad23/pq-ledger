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
| LedgerDO | Email Service | binding | account | signed checkpoint text | retry next day | (planned) |
| LedgerDO | External witness | HTTPS | witness key | checkpoint + consistency proof -> cosig | skip, log | (planned) |
| Admin | Worker | HTTPS | `ADMIN_TOKEN` bearer | audit token request | 401/403 | (planned) |
| ledger-verify | Artifacts | git clone HTTPS | read token | full repo | exit 2 | (planned) |

## HTTP API (v1)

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
