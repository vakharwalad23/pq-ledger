# Tech Stack

Entry format: see `.claude/skills/log-dependency/SKILL.md`.

## Platform

### Cloudflare Workers
| Field | Value |
|---|---|
| Kind | CF product |
| Version | compatibility_date: TBD |
| Used in | apps/ledger-worker |
| Why | edge API, bindings to DO/Artifacts/Email/Secrets |
| How used | fetch handler, RPC to DO |
| Alternatives considered | none (platform choice) |
| What breaks if changed | everything runtime-side |
| Status | GA |
| Added | (planned) |

### Durable Objects (SQLite backend)
| Field | Value |
|---|---|
| Kind | CF product |
| Version | - |
| Used in | apps/ledger-worker (LedgerDO) |
| Why | single-writer per entity, strong ordering, alarms |
| How used | `ctx.storage.sql`, `transactionSync`, alarms |
| Alternatives considered | D1 (no per-entity single writer) |
| What breaks if changed | seq ordering guarantees |
| Status | GA |
| Added | (planned) |

### Cloudflare Artifacts
| Field | Value |
|---|---|
| Kind | CF product |
| Version | - |
| Used in | adapters/artifacts, go/cmd/ledger-verify |
| Why | per-entity git repos, scoped tokens, git clone for auditors |
| How used | binding create/get/createToken; writes via git push |
| Alternatives considered | R2 + custom format |
| What breaks if changed | repo layout, auditor workflow |
| Status | beta |
| Added | (planned) |

### Email Service
| Field | Value |
|---|---|
| Kind | CF product |
| Version | - |
| Used in | adapters/email |
| Why | witness checkpoint delivery |
| How used | send binding |
| Alternatives considered | third-party SMTP API |
| What breaks if changed | witness delivery |
| Status | beta |
| Added | (planned) |

### Secrets Store
| Field | Value |
|---|---|
| Kind | CF product |
| Version | - |
| Used in | adapters/secrets |
| Why | signing keys and HMAC secret off code and DO storage |
| How used | binding get at call time |
| Alternatives considered | wrangler secrets |
| What breaks if changed | signing, auth |
| Status | TBD |
| Added | (planned) |

### Compat flag: webcrypto_modern_algorithms
| Field | Value |
|---|---|
| Kind | compat flag |
| Version | - |
| Used in | apps/ledger-worker, tools/keygen |
| Why | native ML-DSA-65 in Web Crypto |
| How used | `crypto.subtle.sign("ML-DSA-65", ...)` |
| Alternatives considered | WASM ML-DSA |
| What breaks if changed | checkpoint signing |
| Status | opt-in |
| Added | (planned) |

## Libraries

(planned: isomorphic-git, zod, Go ML-DSA, Go slog, vitest-pool-workers)

## Change log

| Date | Item | Action | Version | Reason |
|---|---|---|---|---|
