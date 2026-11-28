# PQ Ledger

Per-entity audit ledger on Cloudflare. Every entity gets its own git repo (Cloudflare Artifacts), entries are Merkle-hashed (RFC 6962), checkpoints are signed with ML-DSA-65 + Ed25519, and witnesses hold signed checkpoints by email. Anyone with a read token can `git clone` and verify.

## Components

- `apps/ledger-worker` - API Worker + `LedgerDO`
- `packages/crypto-ts`, `go/crypto` - shared crypto (byte-identical)
- `packages/sdk-ts`, `go/sdk` - client SDKs
- `go/cmd/ledger-verify` - verifier CLI
- `tools/keygen` - signing key generation

## Prerequisites

- Cloudflare account, Workers Paid
- Wrangler CLI
- Node 22+, pnpm
- Go 1.26+

## Setup

```
cp apps/ledger-worker/.dev.vars.example apps/ledger-worker/.dev.vars
cp .env.example .env
pnpm install
cd apps/ledger-worker && wrangler dev
```

## Verify a ledger

```
ledger-verify clone <remote> --token <read-token>
ledger-verify check <repo-dir>
ledger-verify compare <repo-dir> --checkpoint <checkpoint.txt>
```

## Docs

- `docs/architecture.md`
- `docs/tech-stack.md`
- `docs/connections.md`
- `docs/observability.md`
- `plan/build-plan.md`
