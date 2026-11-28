---
name: update-docs
description: Sync the four maintained docs, README, and CLAUDE.md with code changes. Use after any code change, before committing, or when asked to update docs.
---

# Update Docs

1. Get the change set: `git diff dev...HEAD --stat` and `git diff dev...HEAD`.
2. Map each change to docs:
   - component, module, flow -> `docs/architecture.md`
   - dependency, tool, service, version, compat flag -> `docs/tech-stack.md` (run `log-dependency`)
   - route, RPC method, binding, payload, auth, error -> `docs/connections.md`
   - log event, field, metric, alert -> `docs/observability.md`
   - setup, usage -> `README.md`
   - layout, commands, rules -> `CLAUDE.md`
3. Edit only affected sections. Keep existing structure and table formats.
4. Mark anything not yet built as `(planned)`. Remove `(planned)` for items now built.
5. Check: every new log `event` in code exists in the observability catalog; every new route/RPC exists in connections.
6. Do not create new doc files.
7. Terse: tables and bullets, no paragraphs.
8. Commit separately if code is already committed: `docs(<scope>): <subject>`.
