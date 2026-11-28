# Commits and PRs

## Never

- No `Co-Authored-By` trailers.
- No AI, agent, tool or chat session mentions or links in commits, PR titles, PR bodies or code.
- No "Generated with ..." lines.

## Commits: Conventional Commits 1.0

Format: `<type>(<scope>): <subject>`

- Types: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, `revert`
- Scopes: `worker`, `do`, `crypto-ts`, `crypto-go`, `git`, `email`, `witness`, `tokens`, `sdk-ts`, `sdk-go`, `verify`, `keygen`, `obs`, `docs`, `repo`
- Subject: imperative, lowercase, no period, max 72 chars.
- Body (optional): why, wrapped at 72.
- Breaking change: `!` after scope and `BREAKING CHANGE:` footer.
- One logical change per commit.

Examples:
```
feat(do): add append with receipt
fix(git): retry push on non-fast-forward
refactor(crypto-ts)!: rename leafHash input to bytes
```

## Branches

- `feat/sNN-<slug>`, `fix/<slug>`, `chore/<slug>`
- Branch from `dev`. PR into `dev`. `dev` -> `main` via release PR only.

## PRs

- Title: Conventional Commit format.
- Squash merge into `dev`. Merge commit for `dev` -> `main`.
- Body uses `.github/pull_request_template.md`.
- PR must pass typecheck, tests, `go test -race`, lint.
- PR must update docs and `plan/build-plan.md` status when behavior changes.
