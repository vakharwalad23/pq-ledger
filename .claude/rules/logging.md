# Logging

## Format

- Structured JSON only, one event per line.
- TS: single logger module in each app/package. Go: `log/slog` JSON handler via shared logger.
- Never `console.log` / `fmt.Println` directly.

## Required fields

| Field | Notes |
|---|---|
| `ts` | RFC 3339 UTC |
| `level` | `debug` `info` `warn` `error` |
| `event` | snake_case name from the catalog in `docs/observability.md` |
| `component` | `worker` `do` `git` `email` `witness` `tokens` `sdk` `verify` `keygen` |
| `request_id` | from `X-Request-Id` or generated at edge, propagated everywhere |
| `entity_id` | when applicable |
| `seq` / `from_seq` / `to_seq` / `size` | when applicable |
| `commit_sha` | for git operations |
| `duration_ms` | for timed operations |
| `error_code` / `error` | on failure |

## Rules

- Every new event name added to the catalog in `docs/observability.md` in the same PR.
- Propagate `request_id` across Worker -> DO RPC -> adapters -> SDK responses (`X-Request-Id` header).
- Log at boundaries: request in/out, RPC in/out, adapter call in/out, alarm start/end.
- Never log secrets, tokens, private keys, HMAC values, full payloads, emails in clear. Hash or truncate (`email_hash`, `token_id`).
- Errors logged once, where handled, with full context. No duplicate logging up the stack.
- Security-relevant actions (`token_issued`, `token_revoked`, `key_rotated`, `witness_sent`, `push_fail`) always `info` or higher.
- Log volume: `debug` off in production. No logs inside tight loops.
- Logs must allow tracing any entry from API request to commit SHA to witness email.
