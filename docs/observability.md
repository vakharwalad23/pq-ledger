# Observability

## Log schema

See `.claude/rules/logging.md` for required fields.

## Event catalog

CLI tools (keygen) log JSON lines to stderr; `request_id` is a per-run UUID.
Worker and LedgerDO log one JSON object per line via `apps/ledger-worker/src/logger.ts` (console method = level).
LedgerDO logs one event per successful RPC; failed RPCs throw and are logged once by the caller (worker, planned).
`email_hash` = first 16 hex chars of SHA-256(address as given); `emailHash` in `logger.ts`.

| Event | Component | Level | Key fields | Status |
|---|---|---|---|---|
| request_in | worker | info | request_id, method, path, entity_id | (planned) |
| request_out | worker | info | request_id, status, duration_ms | (planned) |
| auth_fail | worker | warn | request_id, reason | (planned) |
| init | do | info | request_id, entity_id, repo, commit_sha (repo HEAD), outcome (`created`/`recovered`/`existing`), email_hash, duration_ms | built |
| append | do | info | request_id, entity_id, seq, event_id | built |
| append_dup | do | info | request_id, entity_id, seq, event_id | built (single append retry) |
| append_batch | do | info | request_id, entity_id, count, dup_count, from_seq, to_seq (new entries only; absent if all dups) | built |
| receipt_served | do | info | request_id, entity_id, seq | built |
| proof_served | do | info | request_id, entity_id, kind (`inclusion`/`consistency`), seq + size or old_size + new_size | built |
| seal_start | do | info | entity_id, from_seq, to_seq | (planned) |
| seal_ok | do | info | entity_id, size, root, duration_ms | (planned) |
| sign_fail | do | error | entity_id, size, error_code | (planned) |
| push_ok | git | info | request_id, entity_id, commit_sha, to_seq (seal only), attempt, duration_ms | built (`init` logs it; seal alarm planned) |
| push_fail | git | error | request_id, entity_id, commit_sha, to_seq (seal only), attempt, error_code, error | built; one per failed attempt, final failure also thrown |
| witness_sent | email | info | entity_id, size, email_hash | (planned) |
| witness_fail | email | warn | entity_id, size, error | (planned) |
| cosign_ok | witness | info | entity_id, size, witness | (planned) |
| cosign_fail | witness | warn | entity_id, size, witness, error | (planned) |
| token_issued | tokens | info | entity_id, scope, token_id, ttl, actor | (planned) |
| token_revoked | tokens | info | entity_id, token_id, actor | (planned) |
| keys_generated | keygen | info | request_id, key_name, key_ids, out | built |
| key_rotated | keygen | info | request_id, alg, old_key_id, new_key_id | built |
| keygen_fail | keygen | error | request_id, error_code, error | built |
| verify_result | verify | info | repo, size, result, first_bad_seq | (planned) |

## Metrics

| Metric | Source | Alert | Status |
|---|---|---|---|
| unsealed_backlog | DO status | > threshold for 5 min | (planned) |
| seal_latency_ms | seal_ok | p99 > threshold | (planned) |
| push_fail_count | push_fail | > N per hour | (planned) |
| witness_fail_count | witness_fail | any per day | (planned) |
| sign_fail_count | sign_fail | any | (planned) |

## Tracing an issue

1. Start from what you have: `request_id`, `entity_id`, `event_id`, or `seq`.
2. `request_id` or `event_id` -> `request_in`/`append`/`append_batch` -> `entity_id`, `seq`.
   Onboarding: `entity_id` -> `init` -> `repo`, initial `commit_sha`.
3. `entity_id` + `seq` -> `seal_ok` covering seq -> `size`, `root`.
4. `size` -> `push_ok` -> `commit_sha` -> `git show <sha>` in entity repo.
5. `size` -> `witness_sent` -> witness inbox copy.
6. Confirm with `ledger-verify inclusion` and `ledger-verify compare`.

## Retention and audit

- Workers Logs retention: TBD; export via Logpush to long-term storage: (planned)
- Ledger repos are the permanent audit record; logs are operational.
- Security events (`token_*`, `key_rotated`, `push_fail`, `sign_fail`) kept for full retention period.
