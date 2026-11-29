# PQ Ledger on Cloudflare - Build Plan

Entity = any unit that gets its own ledger (user, account, tenant, device, order book, etc.).

## Pipeline

Nothing is in the pipeline. All 16 build steps are done and released as `v1.0.0` (2026-11-29).

Current behavior lives in the four docs (`docs/architecture.md`, `docs/tech-stack.md`, `docs/connections.md`, `docs/observability.md`), not here.

## Adding work

1. Add a row to the status table below (next session `S15`, new step number, branch `feat/sNN-<slug>`, `todo`).
2. Add a `## <step>. <title>` section with the feature bullets (= acceptance checklist).
3. `/start-step <step>`, then `/finish-step`.

## Status

Status: `todo` | `in-progress` | `done` | `blocked`

| Session | Step | Branch | PR | Status |
|---|---|---|---|---|
| S01 | 1 Cloudflare project setup, 2 key generation tool | feat/s01-setup-keygen | #1 | done |
| S02 | 3 core crypto library (TypeScript) | feat/s02-crypto-ts | #2 | done |
| S03 | 5 git push module (spike) | spike/s03-artifacts-push | #3 | done |
| S04 | 4 core crypto library (Go) | feat/s04-crypto-go | #4 | done |
| S05 | 6a ledger DO append, receipts, proofs | feat/s05-ledger-do-append | #5 | done |
| S06 | 5 git push, 6b seal, 7 repo provisioning | feat/s06-seal-push-provision | #6 | done |
| S07 | 8 witness email module | feat/s07-witness | #8 | done |
| S08 | 10 token service, 11 public API | feat/s08-api-tokens | #9 | done |
| S09 | 12 client SDKs | feat/s09-sdks | #10 | done |
| S10 | 13 ledger-verify CLI | feat/s10-verify-cli | #11 | done |
| S11 | 14 observability and alerts | feat/s11-observability | #14 | done |
| S12 | 15 test suite | feat/s12-tests | #17 | done |
| S13 | 16 tamper demo | feat/s13-tamper-demo | #18 | done |
| S14 | 9 external witness client | feat/s14-external-witness | #19 | done |

Releases (dev -> main merge commit, annotated tag): `v0.1.0` after S06 (#7), `v0.2.0` after S10 (#12), `v0.3.0` after S11 (#16), `v1.0.0` after S14 (#20).

## Deploy state

- Prod (`ledger.dhruvvakharwala.dev`) runs the S11 worker, version `18b9c0b3`; S12-S13 changed no worker code.
- `v1.0.0` worker changes (S14 external witness) are not deployed; deploying needs var `EXTERNAL_WITNESSES` (empty = off, no behavior change).

## Known gaps (not scheduled)

- Key rotation across entity repos (new pubkey in every `keys/`, dual-signed checkpoint, self-check accepting the old key); keygen rotation mode exists.
- External witness: no operator has our entity origins registered; no alert on `cosign_fail`; repo README template does not list `.cosig`; witness monitoring endpoint unused.
- TS SDK has no `resendWitness`; neither SDK has getReceipt, consistency proof, witness, admin or checkpoint-by-size calls.
- No CI: TS and Go gates and the `integration` tag run locally.
- Self-check rehashes all leaves daily (O(size)); Workers Logs long-term export (Logpush) not set up.
- `ledger-verify compare` does not decode raw `.eml` (quoted-printable); save the email as text.
- Each `TestTamperDemo` run leaves a broken `tamper-demo-<id>` entity (daily `self_check_failed` by design).
