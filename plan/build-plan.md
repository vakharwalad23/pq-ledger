# PQ Ledger on Cloudflare - Build Plan

Entity = any unit that gets its own ledger (user, account, tenant, device, order book, etc.).

Cycle 2, on top of `v1.0.0`. Inputs: v1.0.0 known gaps and the prior-art review of 2026-11-28 (Azul, Pangea, Tessera / Rekor v2, QLDB, VCP, gittuf, IETF SCITT, C2SP PR 237).

## Plan lifecycle

- One cycle at a time. When every row below is `done` and released, replace this whole file with the single line `Nothing is in the build pipeline right now.`
- Next cycle replaces that line with a fresh plan in this layout. Shipped behavior lives in the four docs, never here.
- Add a step: status row + `## <step>. <title>` section (bullets = acceptance checklist), then `/start-step <step>` and `/finish-step`.

## Status

Status: `todo` | `in-progress` | `done` | `blocked`

| Session | Step | Branch | Depends on | Status | Notes |
|---|---|---|---|---|---|
| S15 | 17 | feat/s15-ci | - | todo | |
| S16 | 18 | feat/s16-checkpoint-v2 | 17 | todo | |
| S17 | 19 | feat/s17-key-rotation | 18 | todo | |
| S18 | 20 | feat/s18-root-log | 18 | todo | |
| S19 | 21 | feat/s19-sdk-parity | 17 | todo | |
| S20 | 22 | feat/s20-ops-hardening | 19 | todo | |
| S21 | 23 | feat/s21-scitt-map | 20 | todo | |
| S22 | 24 | feat/s22-redeploy | 17-23 | todo | |

Milestone (dev -> main, merge commit, tag): `v2.0.0` after S22 (checkpoint format change = major).

## Build Order

17. CI gates
18. Checkpoint format v2 (ML-DSA-44)
19. Key rotation end to end
20. Witness at scale (root log)
21. SDK parity
22. Ops hardening
23. SCITT mapping
24. Redeploy and `v2.0.0` release

---

## 17. CI Gates

Why: every gate runs only on the maintainer's machine.

- GitHub Actions workflow on PRs into `dev` and `main`
- TS job: `pnpm install --frozen-lockfile`, `pnpm -r typecheck`, `pnpm -r lint`, `pnpm -r test`
- Go job: `gofmt -l .` empty, `go vet ./...`, staticcheck v0.8.2 via `go run`, `go test -race ./...`, `go vet -tags integration ./...`
- ASCII check step (`LC_ALL=C grep -rnP '[^\x00-\x7F]' ...`)
- Integration tag compiles only; live tests need prod secrets and stay local
- Actions pinned by version; Node / pnpm / Go versions read from the repo
- `log-dependency` row for GitHub Actions

## 18. Checkpoint Format v2 (ML-DSA-44)

Why: C2SP PR 237 (merged 2026-04-23) makes `0x06` timestamped ML-DSA-44 the standard PQ signature for logs and witnesses. ML-DSA-65 under `0xff` has no identifier, so Tessera / tlog-witness tooling checks only our Ed25519 line. Cheapest now: no live ledger exists after the 2026-11-29 teardown, so no rotation is needed.

- Log signs each checkpoint with ML-DSA-44 `0x06` (`CosignedSubtree`: `subtree/v1\n\0`, name = origin, uint64 timestamp, origin, start 0, end size, root hash; line = 8-byte BE timestamp + signature) plus Ed25519 `0x01`; ML-DSA-65 removed
- Timestamp injected (core has no clock)
- `0x06` does not sign extension lines: confirm checkpoints carry none, or that Ed25519 alone covering them is acceptable
- Origin prefix `.../ledger/v2/` (checkpoint format change = new version per architecture rule); v1 verification dropped since no v1 ledger exists (confirm at start-step)
- TS (`keyid.ts`, `note.ts`, `keys-manifest.ts`) and Go (`algorithms.go`, `note.go`) byte-identical; regenerate `testdata/vectors/signed-note.json` and `repo.json`; Go verifies with `circl` `mldsa44` (already used for cosignatures)
- Interop: a checkpoint we sign verifies with transparency-dev/formats (test-only, as in S14)
- keygen emits ML-DSA-44 + Ed25519; `keys.json` alg `ML-DSA-44`
- Repo README template lists `checkpoints/<size>.cosig` (same repo-format bump)
- Witness email: signature line shrinks (3309 -> 2420 B); confirm the body still renders as one line
- Docs: architecture flows, connections key format, tech-stack (ML-DSA-65 removed)

## 19. Key Rotation End to End

Why: keygen `--rotate` exists; the repo and LedgerDO side do not. A long-lived PQ ledger without rotation is not production-ready.

- Admin route starts rotation: new key signs, old key stays a verifier
- Next seal per entity commits the new pubkey to `keys/` and a dual-signed checkpoint (old + new); later seals use the new key only
- Self-check accepts the previous key until the entity's next seal
- `/.well-known/ledger-keys.json` lists key history with validity range
- `ledger-verify` follows the key chain: each checkpoint verifies with a key valid at its size; a new key without a dual-signed handover is a finding
- Docs: key rotation flow loses `(planned)`

## 20. Witness at Scale (Root Log)

Why: the repo is mutable with account access (S13 force push), so integrity rests on checkpoints held by someone else. Public witnesses register one origin + key per log; one origin per entity does not scale past a handful of entities, so today no witness holds any of ours.

- Root log, origin `ORIGIN_PREFIX + _root` (reserved like `_admin`): one leaf per entity seal = entity origin, size, root hash
- Root log sealed and signed like any ledger; external witnesses cosign the root log only
- Entity repo stores each checkpoint's inclusion proof into a root checkpoint (`checkpoints/<size>.root`)
- `ledger-verify --root <vkey>`: every entity checkpoint is included in a witnessed root checkpoint
- `cosign_fail` alert (missing today); event added to `docs/observability.md`
- Root log is one DO: measure seal fan-in with `TestLoad`; record the ceiling
- Register the root origin + our vkey with at least one public witness (e.g. the transparency.dev witness network); if the operator is slow, row goes `blocked` on that alone

## 21. SDK Parity

Why: SDKs cover the write path only; auditors and admins fall back to raw HTTP.

- Both SDKs: getReceipt, consistencyProof, checkpoint by size, resendWitness (TS lacks it), set witness email, admin token issue / revoke
- Same retry and idempotency rules as existing calls
- Types from `contract.ts` / `contract.go`, additive only
- Tests in the existing SDK harness (workerd for TS, httptest for Go)

## 22. Ops Hardening

Why: v1.0.0 ceilings that cost CPU or block a demo.

- Incremental self-check: verify from the last checked size, O(new leaves) instead of O(size) daily
- Seal range cap: a long outage seals in bounded commits (stored subtree hashes), not one large commit
- `ledger-verify compare` reads a raw `.eml` (MIME, quoted-printable)
- `TestTamperDemo` leaves no broken entity behind (no daily `self_check_failed`); mechanism chosen at start-step

## 23. SCITT Mapping

Why: IETF SCITT is the standards track for this kind of log; a mapping helps adoption and buyer due diligence. Docs-only unless the decision below says otherwise.

- `docs/architecture.md` section mapping event, receipt, inclusion proof, checkpoint, witness, root log to SCITT terms (Signed Statement, Transparency Service, Receipt)
- Gaps vs SCITT listed (COSE encoding, registration policy)
- Decision in Notes: COSE receipt export now, later, or never

## 24. Redeploy and v2.0.0

Why: prod was torn down 2026-11-29 (Deploy state below); v2 needs fresh keys anyway.

- Workers Paid plan active; `pnpm exec wrangler login`
- keygen ML-DSA-44 + Ed25519; 5 secrets recreated in `default_secrets_store` (`MLDSA_PRIVATE_KEY`, `ED25519_PRIVATE_KEY`, `KEYS_JSON`, `API_HMAC_SECRET`, `ADMIN_TOKEN`)
- Email Routing rule `ledger@dhruvvakharwala.dev` -> maintainer inbox recreated (Email Sending is still enabled on the domain)
- `pnpm run deploy` from `apps/ledger-worker`; Artifacts namespace `ledger` reused
- Smoke: init, append, seal, clone, `ledger-verify check / compare / inclusion` intact
- Live `TestRealRepo`, `TestLoad`, `TestTamperDemo`, key rotation drill (19), root log cosigned by a live witness (if 20 is unblocked)
- Root `.env` refreshed with the new secrets
- Release PR dev -> main (merge commit), tag `v2.0.0`; docs deploy state updated

---

## Not scheduled (add when the trigger fires)

| Item | Trigger | Source |
|---|---|---|
| Batcher DO layer in front of an entity's sequencer | one entity needs more than 5000 events/s (rate limit x `MAX_BATCH`) | Azul's single sequencer DO managed 20-30 entries/s before batching |
| Storage adapter off Artifacts (e.g. R2 tiles) | Artifacts beta API or billing breaks the push path | Artifacts is open beta |
| C2SP tlog-tiles read API | a monitor or Tessera tooling wants to read the log | Tessera has no Cloudflare driver |
| Witness monitoring endpoint | auditors need the witness's own latest copy | optional in tlog-witness |
| Logpush long-term log export | audit retention beyond the Workers Logs window | v1.0.0 gap |
| Cloudflare Monitor on `alert_raised` | an email outage must still page someone | v1.0.0 ceiling |

## Deploy state

Prod torn down 2026-11-29 after the v1.0.0 live tests; nothing project-specific bills.

- Deleted: Worker `ledger-worker` with custom domain `ledger.dhruvvakharwala.dev` and DO namespace `ledger-worker_LedgerDO` (all ledger data); 5 Artifacts repos; 5 Secrets Store secrets; Email Routing rule `ledger@`
- Kept (shared or free): Artifacts namespace `ledger` (empty, no delete API), `default_secrets_store`, Email Sending on `dhruvvakharwala.dev`, routing destination addresses
- Local: v1 keys in `tools/keygen/out` (ML-DSA-65, retired by step 18); root `.env` secrets point at deleted infra
