# Observability

## Log schema

See `.claude/rules/logging.md` for required fields.

## Event catalog

CLI tools (keygen, ledger-verify) log JSON lines to stderr; `request_id` is per run (keygen UUID, ledger-verify `crypto/rand.Text`); ledger-verify writes its report to stdout and never logs the token.
Worker and LedgerDO log one JSON object per line via `apps/ledger-worker/src/logger.ts` (console method = level); stored by Workers Logs (`observability.enabled` in wrangler.jsonc).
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
| seal_ok | do | info | request_id, entity_id, from_seq, to_seq, size, root, commit_sha, pending (unsealed after the seal), checkpoint_count, duration_ms | built; pending + checkpoint_count S11 |
| seal_fail | do | error | request_id, entity_id, from_seq + to_seq (once a pending seal exists), pending, retry_in_ms, error_code (`key_mismatch`/`invalid_config` = signing, `git_push_*` = push), error | built; replaces planned `sign_fail` |
| push_ok | git | info | request_id, entity_id, commit_sha, to_seq (seal only), size (cosign only), attempt, duration_ms | built (`init`, seal, cosign commit) |
| push_fail | git | error | request_id, entity_id, commit_sha, to_seq (seal only), size (cosign only), attempt, error_code, error | built; one per failed attempt, final failure also thrown |
| witness_email_set | do | info | request_id, entity_id, email_hash, changed | built |
| witness_sent | email | info | request_id (alarm run or RPC), entity_id, size, email_hash, trigger (`daily`/`resend`) | built |
| witness_fail | email | warn | request_id (alarm run), entity_id, size, retry_at (next daily run), error_code (`email_send_failed`), error | built (daily job only; resend failures are thrown) |
| self_check_ok | do | info | request_id (alarm run), entity_id, size, commit_sha, duration_ms | built (S11) |
| self_check_fail | do | error | request_id (alarm run), entity_id, faults (`head_moved`/`latest_mismatch`/`bad_signature`/`root_mismatch`), size, commit_sha (recorded HEAD), remote_sha, duration_ms; a check that threw: faults `check_error` + error_code, error | built (S11) |
| alert_raised | do | error | request_id (alarm run), entity_id, alert (`seal_failing`/`signing_failed`/`backlog`/`witness_failing`/`self_check_failed`), seal_fail_streak, backlog, faults | built (S11); once per raise, not per retry |
| alert_cleared | do | info | request_id (alarm run), entity_id, alert | built (S11) |
| alert_email_fail | email | warn | request_id (alarm run), entity_id, alerts, email_hash, error_code, error | built (S11); not retried, alert stays active |
| cosign_ok | witness | info | request_id (alarm run), entity_id, witness (cosigner name), size, old_size (size the request extended from; after a 409, the size the witness named) | built (S14); cosignature verified, not yet committed |
| cosign_fail | witness | warn / error | request_id (alarm run), entity_id, witness, size, error_code (`witness_rejected` = HTTP status or 409 size beyond the ledger, `invalid_signature` / `invalid_note` = bad reply, `invalid_key` = bad vkey, `TimeoutError`/fetch errors), error | built (S14); warn per witness, retried at the next daily run; error without witness/size when the run itself failed (repo read) |
| cosig_pushed | witness | info | request_id (alarm run), entity_id, size, witnesses (new in this commit), commit_sha, duration_ms | built (S14); `checkpoints/<size>.cosig` landed |
| cosig_push_fail | witness | error | request_id (alarm run), entity_id, retry_in_ms, error_code, error | built (S14); `pending_cosign` kept, pushed again at the next alarm (60 s); seals fail with `git_push_rejected` meanwhile only if the cosign commit actually landed |
| token_issued | tokens | info | request_id, entity_id, scope (`read`), token_id, ttl, actor (`admin`) | built; after the `_admin` record succeeds |
| token_revoked | tokens | info | request_id, entity_id, token_id, actor (`admin`) | built; after the `_admin` record succeeds |
| keys_generated | keygen | info | request_id, key_name, key_ids, out | built |
| key_rotated | keygen | info | request_id, alg, old_key_id, new_key_id | built |
| keygen_fail | keygen | error | request_id, error_code, error | built |
| verify_result | verify | info | request_id, command (`check`/`compare`/`payloads`/`inclusion`), repo, size, result (`intact`/`tampered`), seq (inclusion), first_bad_seq (tampered), duration_ms | built (S10) |
| verify_fail | verify | error | request_id, command, error_code (`invalid_args`/`read_failed`/`invalid_keys`/`invalid_checkpoint`/`invalid_proof`/`invalid_export`/`git_failed`/`internal_error`), error, duration_ms | built (S10); exit 2 |
| clone_ok | verify | info | request_id, command (`clone`), remote (userinfo redacted), repo, commit_sha, duration_ms | built (S10) |

## Metrics

Log fields, queried in Workers Logs Query Builder (filter `event`, group by `entity_id`); no Analytics Engine.

| Metric | Source | Query | Status |
|---|---|---|---|
| unsealed_backlog | `pending` on seal_ok / seal_fail | max(pending) | built (S11) |
| seal_latency_ms | seal_ok `duration_ms` | p99(duration_ms) | built |
| push_fail_count | push_fail (one per attempt) | count, by error_code | built |
| repo_size | seal_ok `size` (entries) + `checkpoint_count` (files in flat `checkpoints/`, one per seal) | max(checkpoint_count), max(size) | built (S11); Artifacts reports no byte size |
| witness_fail_count | witness_fail | count | built |
| seal_fail_count | seal_fail | count, by error_code | built |
| cosign_fail_count | cosign_fail | count, by witness, error_code | built (S14) |

## Alerts

Evaluated by LedgerDO at the end of every alarm run (`core/alerts.ts`, state in meta). A raise logs `alert_raised` and emails `ALERT_EMAIL` once (all alerts raised in that run); a clear logs `alert_cleared`, no email.

| Alert | Raised when | Cleared when | Status |
|---|---|---|---|
| seal_failing | `ALERT_SEAL_FAILS` (3) consecutive failed seal runs (retried every 60 s) | a seal run that does not fail | built (S11) |
| signing_failed | a seal run fails before its pending seal is saved (keys, signer config, signing) | the next seal run does not fail that way | built (S11) |
| backlog | unsealed entries > `ALERT_BACKLOG` (1000) after the run | backlog <= threshold | built (S11) |
| witness_failing | the daily witness send failed | the next daily send succeeds | built (S11) |
| self_check_failed | self-check found a fault | the next self-check is clean | built (S11) |
| external witness failing | - | - | not an alert (S14): `cosign_fail` is logged only; a stuck `pending_cosign` that blocks seals surfaces as `seal_failing` |

Optional: a Cloudflare Monitor (Alerts > Monitors) on `alert_raised` for webhook / PagerDuty delivery; not set up.

## Self-check

- Every `SELF_CHECK_INTERVAL_MS` (1 day) in the alarm, after seal and witness; first alarm after deploy or `init` only schedules it; skipped while a pending seal exists
- `head_moved`: repo HEAD != recorded `head_sha`
- `latest_mismatch`: `checkpoints/latest` at repo HEAD != stored latest note
- `bad_signature`: stored latest note not signed by every active key, or its size / root != the checkpoint row
- `root_mismatch`: Merkle root of stored leaf hashes at that size != checkpoint root
- `check_error`: the check threw (Artifacts or Secrets Store unreachable)

## Tracing an issue

1. Start from what you have: `request_id` (every API response carries it in `X-Request-Id` and in error bodies; SDKs send one per call, reused across retries, and expose it on errors as `requestId` / `RequestID`), `entity_id`, `event_id`, `seq`, or `token_id`.
2. `request_id` or `event_id` -> `request_in`/`append`/`append_batch` -> `entity_id`, `seq`.
   Onboarding: `entity_id` -> `init` -> `repo`, initial `commit_sha`.
3. `entity_id` + `seq` -> `seal_ok` with from_seq <= seq <= to_seq -> `size`, `root`, `commit_sha` (same `request_id` on its `push_ok`).
4. `size` -> `push_ok` -> `commit_sha` -> `git show <sha>` in entity repo.
5. `entity_id` + `size` -> first `witness_sent` with size >= it -> `email_hash` -> witness inbox copy (subject `Your ledger checkpoint: <size> entries`).
6. External witness: `entity_id` + `size` -> `cosign_ok` (witness, old_size) -> `cosig_pushed` with the same `request_id` -> `commit_sha` -> `checkpoints/<size>.cosig` in the repo.
7. Confirm with `ledger-verify inclusion`, `ledger-verify compare`, and `ledger-verify check --witness <vkey>`.
8. Tokens: `token_id` -> `token_issued`/`token_revoked` log (`request_id`, `entity_id`) -> `_admin` ledger entry `event_id` `token_issued:<token_id>` -> its `seal_ok` / `commit_sha` in repo `entity-_admin`.
9. Alert email: `entity_id` + alert -> `alert_raised` -> its `request_id` (alarm run) -> `seal_fail` / `witness_fail` / `self_check_fail` with the same `request_id`.
10. Force-pushed repo (S13 tamper demo; by design, not yet observed): `self_check_fail` faults `head_moved` + `latest_mismatch`, `remote_sha` = the foreign HEAD; a later seal -> `push_fail` `git_push_rejected`. Auditor side: `ledger-verify compare` with a witness email -> `held_mismatch`.

## Retention and audit

- Workers Logs retention: TBD; export via Logpush to long-term storage: (planned)
- Ledger repos are the permanent audit record; logs are operational.
- Security events (`token_*`, `key_rotated`, `push_fail`, `seal_fail`, `self_check_fail`, `alert_*`) kept for full retention period.
