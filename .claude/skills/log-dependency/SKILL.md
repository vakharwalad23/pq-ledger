---
name: log-dependency
description: Record a library, tool, Cloudflare product, compatibility flag, or runtime version that was added, upgraded, or removed into docs/tech-stack.md. Use whenever package.json, go.mod, wrangler config, or tooling changes.
---

# Log Dependency

1. Detect changes: `git diff dev...HEAD -- '**/package.json' '**/go.mod' '**/wrangler.*' pnpm-lock.yaml go.work`.
2. For each added/upgraded/removed item, update its entry in `docs/tech-stack.md`:

```
### <name>
| Field | Value |
|---|---|
| Kind | library / tool / CF product / compat flag / runtime |
| Version | exact pinned version |
| Used in | package/module paths |
| Why | one line |
| How used | one line, key APIs |
| Alternatives considered | one line |
| What breaks if changed | concrete impact |
| Status | GA / beta / experimental |
| Added | YYYY-MM-DD |
```

3. Append one row to the change log table at the bottom of `docs/tech-stack.md`:
   `| YYYY-MM-DD | <name> | added/upgraded/removed | <from> -> <to> | <reason> |`
4. Removed items: keep the entry, set Status `removed` with date.
5. Pin exact versions in manifests (no `^`/`~` for crypto and git libs).
