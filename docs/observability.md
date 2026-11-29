# Observability

## Log schema

See `.claude/rules/logging.md` for required fields.

## Event catalog

CLI tools (keygen, ledger-verify) log JSON lines to stderr; `request_id` is per run (keygen UUID, ledger-verify `crypto/rand.Text`); ledger-verify writes its report to stdout and never logs the token.
Worker and LedgerDO log one JSON object per line via `apps/ledger-worker/src/logger.ts` (console method = level).
LedgerDO logs one event per successful RPC; failed RPCs throw and are logged once by the Worker in `request_out` (`error_code`, `error`).
Worker `request_out` level: `error` for 5xx, else `info`; auth failures add one `auth_fail` (warn), not an error on `request_out`.
`email_hash` = first 16 hex chars of SHA-256(address as given); `emailHash` in `logger.ts`.

| Event | Component | Level | Key fields | Status |
|---|---|---|---|---|
| request_in | worker | info | request_id, method, path, entity_id (entity routes) | built |
| request_out | worker | info / error (5xx) | request_id, status, duration_ms, error_code + error (thrown failures only) | built |
| auth_fail | worker | warn | request_id, entity_id, reason (`missing_signature`/`bad_timestamp`/`clock_skew`/`bad_signature`/`bad_admin_token`) | built |
| init | do | info | request_id, entity_id, repo, commit_sha (repo HEAD), outcome (`created`/`recovered`/`existing`), email_hash, duration_ms | built |
| append | do | info | request_id, entity_id, seq, event_id | built |
| append_dup | do | info | request_id, entity_id, seq, event_id | built (single append retry) |
| append_batch | do | info | request_id, entity_id, count, dup_count, from_seq, to_seq (new entries only; absent if all dups) | built |
| receipt_served | do | info | request_id, entity_id, seq | built |
| checkpoint_served | do | info | request_id, entity_id, size | built |
| status_served | do | info | request_id, entity_id, size, pending | built |
| proof_served | do | info | request_id, entity_id, kind (`inclusion`/`consistency`), seq + size or old_size + new_size | built |
| seal_start | do | info | request_id (per alarm run), entity_id, from_seq, to_seq | built |
| seal_ok | do | info | request_id, entity_id, from_seq, to_seq, size, root, commit_sha, duration_ms | built |
| seal_fail | do | error | request_id, entity_id, from_seq + to_seq (once a pending seal exists), retry_in_ms, error_code (`key_mismatch`/`invalid_config` = signing, `git_push_*` = push), error | built; replaces planned `sign_fail` |
| push_ok | git | info | request_id, entity_id, commit_sha, to_seq (seal only), attempt, duration_ms | built (`init` and seal) |
| push_fail | git | error | request_id, entity_id, commit_sha, to_seq (seal only), attempt, error_code, error | built; one per failed attempt, final failure also thrown |
| witness_email_set | do | info | request_id, entity_id, email_hash, changed | built |
| witness_sent | email | info | request_id (alarm run or RPC), entity_id, size, email_hash, trigger (`daily`/`resend`) | built |
| witness_fail | email | warn | request_id (alarm run), entity_id, size, retry_at (next daily run), error_code (`email_send_failed`), error | built (daily job only; resend failures are thrown) |
| cosign_ok | witness | info | entity_id, size, witness | (planned) |
| cosign_fail | witness | warn | entity_id, size, witness, error | (planned) |
| token_issued | tokens | info | request_id, entity_id, scope (`read`), token_id, ttl, actor (`admin`) | built; after the `_admin` record succeeds |
| token_revoked | tokens | info | request_id, entity_id, token_id, actor (`admin`) | built; after the `_admin` record succeeds |
| keys_generated | keygen | info | request_id, key_name, key_ids, out | built |
| key_rotated | keygen | info | request_id, alg, old_key_id, new_key_id | built |
| keygen_fail | keygen | error | request_id, error_code, error | built |
| verify_result | verify | info | request_id, command (`check`/`compare`/`payloads`/`inclusion`), repo, size, result (`intact`/`tampered`), seq (inclusion), first_bad_seq (tampered), duration_ms | built (S10) |
| verify_fail | verify | error | request_id, command, error_code (`invalid_args`/`read_failed`/`invalid_keys`/`invalid_checkpoint`/`invalid_proof`/`invalid_export`/`git_failed`/`internal_error`), error, duration_ms | built (S10); exit 2 |
| clone_ok | verify | info | request_id, command (`clone`), remote (userinfo redacted), repo, commit_sha, duration_ms | built (S10) |

## Metrics

| Metric | Source | Alert | Status |
|---|---|---|---|
| unsealed_backlog | DO status | > threshold for 5 min | (planned) |
| seal_latency_ms | seal_ok | p99 > threshold | (planned) |
| push_fail_count | push_fail | > N per hour | (planned) |
| witness_fail_count | witness_fail | any per day | (planned) |
| seal_fail_count | seal_fail (error_code split signing vs push) | any signing code; push codes > N per hour | (planned) |

## Tracing an issue

1. Start from what you have: `request_id` (every API response carries it in `X-Request-Id` and in error bodies; SDKs send one per call, reused across retries, and expose it on errors as `requestId` / `RequestID`), `entity_id`, `event_id`, `seq`, or `token_id`.
2. `request_id` or `event_id` -> `request_in`/`append`/`append_batch` -> `entity_id`, `seq`.
   Onboarding: `entity_id` -> `init` -> `repo`, initial `commit_sha`.
3. `entity_id` + `seq` -> `seal_ok` with from_seq <= seq <= to_seq -> `size`, `root`, `commit_sha` (same `request_id` on its `push_ok`).
4. `size` -> `push_ok` -> `commit_sha` -> `git show <sha>` in entity repo.
5. `entity_id` + `size` -> first `witness_sent` with size >= it -> `email_hash` -> witness inbox copy (subject `Your ledger checkpoint: <size> entries`).
6. Confirm with `ledger-verify inclusion` and `ledger-verify compare`.
7. Tokens: `token_id` -> `token_issued`/`token_revoked` log (`request_id`, `entity_id`) -> `_admin` ledger entry `event_id` `token_issued:<token_id>` -> its `seal_ok` / `commit_sha` in repo `entity-_admin`.

## Retention and audit

- Workers Logs retention: TBD; export via Logpush to long-term storage: (planned)
- Ledger repos are the permanent audit record; logs are operational.
- Security events (`token_*`, `key_rotated`, `push_fail`, `seal_fail`) kept for full retention period.
