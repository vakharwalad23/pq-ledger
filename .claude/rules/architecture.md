# Architecture and Modules

Goal: the client-facing contract (HTTP API, SDK surface, CLI flags, repo file format, checkpoint format) changes only for upgrades or additions. Everything behind it is swappable.

## Layers (dependencies point inward only)

```
transport   routes, handlers, CLI commands, SDK methods
service     use cases (append, seal, witness, issue token)
core        pure logic (merkle, checkpoint, canonical json) - no IO
adapters    Artifacts, Email, Secrets, storage, external witness
```

- `core` imports nothing from other layers. No IO, no bindings, no clock (inject it).
- `service` depends on `core` and on adapter interfaces, never on concrete adapters.
- `transport` calls `service` only. Handlers never touch `env.*` bindings directly.
- Adapters implement interfaces defined in `service`. Swapping an adapter never changes `service` or `transport`.

## Contracts

- Public contract types live in one module per language (`contract.ts`, `contract.go`).
- API is versioned (`/v1`). Breaking changes require `/v2`, never edit `/v1` semantics.
- Additions are backward compatible: new optional fields, new routes.
- Repo layout and checkpoint format are versioned in the checkpoint origin (`.../v1/`).
- DO RPC methods are an internal contract: typed, documented in `docs/connections.md`.

## Modules

- One responsibility per module. Max one exported concept per file where practical.
- No circular imports.
- Config read once at the edge, passed down as typed values.
- Feature flags and env vars resolved in transport/bootstrap, not deep in logic.
- TS and Go crypto must stay byte-identical; shared vectors in `testdata/vectors/` are the source of truth.
