---
paths:
  - "**/*.ts"
  - "**/*.tsx"
---

# TypeScript

## Compiler

- `strict: true`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`.
- Types generated with `wrangler types`; never hand-write `Env`.

## Types

- No `any`. Use `unknown` and narrow.
- No non-null assertion `!`. No `as` casts except at validated boundaries.
- Explicit return types on exported functions.
- `readonly` for data that must not mutate. Prefer `as const` for literals.
- Discriminated unions for states and results. Exhaustive `switch` with `never` check.
- Branded types for IDs and hashes (`EntityId`, `Seq`, `Hash32`).
- Validate every external input at the transport boundary with hand-written guards (`core/*` check functions); no zod.
- `Uint8Array` for bytes, never strings, until encoding at the edge.

## Async and errors

- No floating promises. Await, return, or `ctx.waitUntil`.
- Typed errors (`LedgerError` with `code`). Never throw strings.
- No `try/catch` that swallows. Log with context and rethrow or map.

## Workers / Durable Objects safety

- Seq assignment + insert + frontier update in one `ctx.storage.transactionSync`.
- No `await` between reading and writing state that must be atomic.
- One-time init inside `ctx.blockConcurrencyWhile`.
- Single alarm, multiplexed; always reschedule before returning.
- Outbound IO (git push, email) never inside the append path.
- Idempotency on every retried operation (`event_id`, `toSeq`).
- Secrets read via bindings at call time, never cached in module scope.
- No global mutable state in Worker module scope.
