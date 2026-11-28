# Docs

## Files (fixed set, do not add more)

- `AGENTS.md` - points to `CLAUDE.md` and `README.md`
- `CLAUDE.md` - agent working rules, layout, commands
- `README.md` - project overview, setup, usage
- `docs/architecture.md` - technical architecture and flows
- `docs/tech-stack.md` - every library/tool/service: what, version, why, how used, what breaks on change
- `docs/connections.md` - every piece, how it connects, what data passes, auth, failure behavior
- `docs/observability.md` - logging schema, event catalog, tracing an issue end to end, audit retention
- `plan/build-plan.md` - build order, features, flows, step status (plan, not a doc)

## When to update

- New/changed component or flow -> `architecture.md`
- Any dependency/tool/service added, upgraded, removed, or config flag changed -> `tech-stack.md` (use `log-dependency` skill)
- New/changed route, RPC method, binding, payload, auth -> `connections.md`
- New/changed log event, field, metric, alert -> `observability.md`
- Setup or usage change -> `README.md`
- Layout, command, or rule change -> `CLAUDE.md`

## Style

- Terse. Tables and bullets. No prose paragraphs.
- Docs change in the same PR as the code.
- Never document planned behavior as current. Mark unbuilt items `(planned)`.
