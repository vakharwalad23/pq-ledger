# CLAUDE.md

## Project

PQ Ledger: per-entity, post-quantum signed, git-cloneable audit ledger on Cloudflare Workers, Durable Objects and Artifacts.

## Layout

```
apps/ledger-worker/      Worker + LedgerDO (TypeScript)
packages/crypto-ts/      Merkle, checkpoint, signed-note (TypeScript)
packages/sdk-ts/         TypeScript client SDK
go/crypto/               Go parity of crypto-ts
go/sdk/                  Go client SDK
go/cmd/ledger-verify/    Verifier CLI
tools/keygen/            Key generation tool
testdata/vectors/        Shared TS/Go test vectors
docs/                    The four maintained docs
plan/build-plan.md       Build order, features, flows, step status
```

## Rules

All files in `.claude/rules/` apply to every task:

- `comments.md` - when to comment, when not to
- `commits-and-prs.md` - Conventional Commits, PR format, no attribution lines
- `architecture.md` - layered modules, stable public contract
- `clean-code.md` - no junk, no dead code
- `typescript.md` - strict typing, Workers/DO safety
- `go.md` - concurrency, channels, defer, race-free
- `docs.md` - the four docs, when to update
- `logging.md` - structured, traceable, audit-ready logs
- `ascii.md` - ASCII characters only, everywhere

## Skills

- `start-step` - begin a build step session
- `finish-step` - close a build step session (tests, docs, plan status, PR)
- `update-docs` - sync the four docs with code changes
- `log-dependency` - record any library/tool add, upgrade or removal

## Session protocol

- One build step per session, on its own branch from `dev`.
- Start: `/start-step <n>`. End: `/finish-step`.
- State lives in the repo (plan status + docs), never only in chat.
- Plan cycle: when every step is `done` and released, `plan/build-plan.md` becomes the single line `Nothing is in the build pipeline right now.`; the next cycle replaces it with a fresh plan.

## Branches

- `main` - released, tagged
- `dev` - integration
- `feat/sNN-<slug>` - one per build step, PR into `dev`

## Commands

```
pnpm install
pnpm -r typecheck
pnpm -r lint
pnpm -r test
cd apps/ledger-worker && pnpm dev
cd tools/keygen && pnpm keygen --name <KEY_NAME>
cd go && go vet ./... && go test -race ./...
cd go && go run honnef.co/go/tools/cmd/staticcheck@v0.8.2 ./...
cd go && go run ./cmd/ledger-verify check <repo-dir>
cd go && go vet -tags integration ./... && go run honnef.co/go/tools/cmd/staticcheck@v0.8.2 -tags integration ./...
cd go && go test -tags integration -count=1 -v -run 'TestRealRepo|TestLoad' ./cmd/ledger-verify   # live, env vars in README
cd go && go test -tags integration -count=1 -v -run TestTamperDemo ./cmd/ledger-verify   # live tamper demo, new entity per run
cd apps/ledger-worker && UPDATE_VECTORS=1 node --test src/core/repo-vector.test.ts   # regenerate testdata/vectors/repo.json
cd go && UPDATE_VECTORS=1 go test -run TestCosignature ./crypto   # regenerate testdata/vectors/cosignature.json (reference-signed)
```
