---
name: finish-step
description: Close a build step session - verify, update docs and plan status, open PR into dev. Use at the end of every session, or when context is running low to write a handoff.
---

# Finish Step

1. Verify:
   - `pnpm -r typecheck && pnpm -r lint && pnpm -r test`
   - `cd go && gofmt -l . && go vet ./... && go test -race ./...`
   - Walk the acceptance checklist from section N; mark each item done or not.
2. Clean: no debug prints, no commented-out code, no stray TODOs, no unused exports, no non-ASCII characters (`LC_ALL=C grep -rnP '[^\x00-\x7F]' --exclude-dir=node_modules --exclude-dir=.git .`).
3. Run `log-dependency` if manifests changed.
4. Run `update-docs`.
5. Update `plan/build-plan.md` status table row N:
   - `done` if all checklist items pass, else `in-progress`
   - `Notes`: max 3 lines - what is left, gotchas, decisions taken
6. Commit remaining changes (Conventional Commits, no attribution lines).
7. If done:
   - `git push -u origin feat/sNN-<slug>`
   - `gh pr create --base dev --title "feat(<scope>): <step summary>" --body-file` using `.github/pull_request_template.md`
8. If not done: push branch, leave PR as draft, Notes is the handoff for `/start-step N resume`.
