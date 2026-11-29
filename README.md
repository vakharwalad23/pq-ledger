# PQ Ledger

Per-entity audit ledger on Cloudflare. Every entity gets its own git repo (Cloudflare Artifacts), entries are Merkle-hashed (RFC 6962), checkpoints are signed with ML-DSA-65 + Ed25519, and witnesses hold signed checkpoints by email and, optionally, cosign them as C2SP tlog witnesses. Anyone with a read token can `git clone` and verify.

## Components

- `apps/ledger-worker` - API Worker + `LedgerDO`
- `packages/crypto-ts`, `go/crypto` - shared crypto (byte-identical)
- `packages/sdk-ts`, `go/sdk` - client SDKs
- `go/cmd/ledger-verify` - verifier CLI
- `tools/keygen` - signing key generation

## Prerequisites

- Cloudflare account, Workers Paid
- Wrangler CLI
- Node 24+, pnpm
- Go 1.26+
- git 2.32+ (worker tests, Artifacts local simulator)

## Setup (local)

```
cp .env.example .env
pnpm install
pnpm -r typecheck        # also generates apps/ledger-worker/worker-configuration.d.ts
pnpm -r lint
pnpm -r test
cd go && go vet ./... && go test -race ./...
cd apps/ledger-worker && pnpm dev
```

## Generate signing keys

```
cd tools/keygen
pnpm keygen --name <KEY_NAME> [--out out] [--valid-from <ISO date>]
pnpm keygen --name <NEW_KEY_NAME> --out out-k2 --rotate out/keys/keys.json
```

- `--out` must not exist; keygen never overwrites keys.
- Output: `private-mldsa65.jwk`, `private-ed25519.jwk` (mode 0600, gitignored), `keys/ledger-mldsa65.pub`, `keys/ledger-ed25519.pub`, `keys/keys.json`, `rotation.json` (rotate only).
- `<KEY_NAME>` must match `KEY_NAME` in `apps/ledger-worker/wrangler.jsonc`; no spaces or `+`.
- Load both private JWKs and `keys/keys.json` into Secrets Store (below); on rotation update all three. The worker refuses to sign (`key_mismatch`) unless the private keys are the active keys in `KEYS_JSON`.

## Secrets (local and remote)

Pipe values from files so they never land in shell history. Omit `--remote` for local dev (stored in `.wrangler/state`).

```
cd apps/ledger-worker
pnpm exec wrangler secrets-store secret create <STORE_ID> --name MLDSA_PRIVATE_KEY --scopes workers [--remote] < ../../tools/keygen/out/private-mldsa65.jwk
pnpm exec wrangler secrets-store secret create <STORE_ID> --name ED25519_PRIVATE_KEY --scopes workers [--remote] < ../../tools/keygen/out/private-ed25519.jwk
pnpm exec wrangler secrets-store secret create <STORE_ID> --name KEYS_JSON --scopes workers [--remote] < ../../tools/keygen/out/keys/keys.json
pnpm exec wrangler secrets-store secret create <STORE_ID> --name API_HMAC_SECRET --scopes workers [--remote]
pnpm exec wrangler secrets-store secret create <STORE_ID> --name ADMIN_TOKEN --scopes workers [--remote]
```

## Provision Cloudflare resources

1. Workers Paid plan (Artifacts binding fails deploy on Free: code 10403); `pnpm exec wrangler login`.
2. Secrets Store (one per account): `pnpm exec wrangler secrets-store store list --remote`, or `store create ledger --remote` if none; put its ID in every `store_id`; load the 5 secrets above with `--remote`.
3. Artifacts: namespace `ledger` is created with its first repo (no create command); check with `pnpm exec wrangler artifacts namespaces get ledger`.
4. Email: `pnpm exec wrangler email sending enable <your-domain>`; add the records from `pnpm exec wrangler email sending dns get <your-domain>` to the zone (not added automatically).
5. `wrangler.jsonc`: `ORIGIN_PREFIX`, `KEY_NAME`, `GIT_AUTHOR_EMAIL`, `routes` custom domain, `allowed_sender_addresses`, `WITNESS_FROM` (one of the allowed senders), `VERIFY_URL`, `WITNESS_EMAIL_HOUR` + `WITNESS_TZ` (daily witness email time), `ADMIN_WITNESS_EMAIL` (inbox for the `_admin` token ledger's checkpoints), `EVENT_TYPES` (optional comma list), `ratelimits` limit (default 100 requests / 10 s per entity), `ALERT_EMAIL` (operator inbox for alerts), `ALERT_SEAL_FAILS` + `ALERT_BACKLOG` (alert thresholds), `SELF_CHECK_INTERVAL_MS` (default 1 day), `EXTERNAL_WITNESSES` (optional, see below).
6. `pnpm run deploy` from `apps/ledger-worker` (plain `pnpm deploy` is pnpm's own workspace command).

### External witnesses (optional)

- Each entity is its own log: the witness operator registers origin `ORIGIN_PREFIX + <entity_id>` with our Ed25519 vkey (`keys/ledger-ed25519.pub`).
- Set `EXTERNAL_WITNESSES` to a JSON string: `[{"url":"https://<submission prefix>","vkey":"<witness vkey>"}]`; vkey type `0x04` (Ed25519 cosignature) or `0x06` (ML-DSA-44).
- The daily witness run then posts `add-checkpoint` to each witness and commits verified lines to `checkpoints/<size>.cosig`; empty (default) = off.

## Call the API

Full route table: `docs/connections.md` (HTTP API). Backend routes are HMAC-signed over `ts\nMETHOD\npath?query\nbody`; admin routes take the `ADMIN_TOKEN` bearer.

```
base=https://ledger.dhruvvakharwala.dev
target=/v1/entities/user-42/events          # path + query exactly as sent
body='{"event_id":"ev-1","type":"login","entity_id":"user-42","ts":1764400000000}'
ts=$(date +%s)
sig=$(printf '%s\nPOST\n%s\n%s' "$ts" "$target" "$body" | openssl dgst -sha256 -hmac "$API_HMAC_SECRET" -hex | sed 's/^.* //')
curl -sS "$base$target" -H "X-Ledger-Ts: $ts" -H "X-Ledger-Sig: $sig" --data "$body"

# auditor read token (admin), default ttl 86400 s, max 604800
curl -sS -X POST "$base/v1/entities/user-42/audit-token" -H "Authorization: Bearer $ADMIN_TOKEN" --data '{"ttl":86400}'
```

- Every issued or revoked token is recorded in the `_admin` ledger (repo `entity-_admin`); revoke with `DELETE /v1/entities/<id>/audit-tokens/<token_id>`.
- Public: `GET /verify`, `GET /.well-known/ledger-keys.json`.

## Use an SDK

TypeScript (`@pq-ledger/sdk-ts`, Node 24+ or Workers):

```ts
import { LedgerClient } from "@pq-ledger/sdk-ts";

const ledger = new LedgerClient({ baseUrl, hmacSecret: API_HMAC_SECRET }); // payloadMode: "hash_only" keeps data in your store
await ledger.init("user-42", "witness@example.com");
const receipt = await ledger.append("user-42", {
  event_id: "order-77:v3", // stable per source change: retries reuse it
  type: "record_updated",
  ts: Date.now(),
  actor: "u-9",
  data: { order: 77, status: "paid" },
});
// store receipt.seq + receipt.leaf_hash next to the source record
```

Go (`github.com/vakharwalad23/pq-ledger/go/sdk`):

```go
c, err := sdk.New(sdk.Config{BaseURL: baseURL, HMACSecret: secret})
receipt, err := c.Append(ctx, "user-42", sdk.Event{EventID: "order-77:v3", Type: "record_updated", TS: time.Now().UnixMilli(), Data: order})
```

- Methods: `init`, `append`, `appendBatch` (atomic, <= `MAX_BATCH`), `getCheckpoint` (latest signed note), `getInclusionProof(seq, size)`; Go also `ResendWitness` (email the latest checkpoint now).
- Retries 429, 5xx and network errors (3 attempts) with the same `event_id`; resending an `event_id` with other content fails `event_id_conflict`.
- `hash_only`: `data` is sent as `{ "sha256": dataHash(data) }`; keep the original `data` to recompute the leaf.
- Errors: `LedgerClientError` / `*sdk.APIError` with `code`, status and `request_id` to quote.

## Verify a ledger

Build (Go >= 1.25, git on PATH): `cd go && go build -o ledger-verify ./cmd/ledger-verify`

```
LEDGER_VERIFY_TOKEN=<read-token> ledger-verify clone <remote>   # or --token; remote + token from POST /audit-token
ledger-verify check <repo-dir>
ledger-verify compare <repo-dir> --checkpoint <witness-email.txt>
ledger-verify payloads <repo-dir> --export <events.jsonl>       # hash_only: {"seq": n, "event": {...}} per line
ledger-verify inclusion --seq <n> --proof <proof.json> --checkpoint <note> --keys <keys.json>
```

- Exit codes: 0 intact, 1 tampered, 2 error; `--json` for a machine-readable report.
- `--keys <keys.json>` (e.g. from `/.well-known/ledger-keys.json`) pins the trusted keys instead of the repo's own `keys/keys.json`.
- `--witness <vkey>` (repeatable) pins an external witness: its `checkpoints/<size>.cosig` lines must verify and it must have cosigned at least once; the report lists the latest size each one cosigned.
- Tampered output names `first_bad_seq`: the lowest entry not proven intact.

## Integration and load tests

Against a deployed Worker; they write real ledger entries (append-only, permanent).

```
set -a && . ./.env && set +a      # LEDGER_API_URL, LEDGER_API_HMAC_SECRET, LEDGER_ADMIN_TOKEN
cd go && LEDGER_IT_ENTITY=<entity> LEDGER_LOAD_ENTITY=<entity> LEDGER_IT_WITNESS=<email> \
  go test -tags integration -count=1 -v -run 'TestRealRepo|TestLoad' ./cmd/ledger-verify
```

- `TestRealRepo`: init, append 3 events, wait for the seal, issue (and revoke) a 600 s audit token, `ledger-verify` clone + check + compare + inclusion.
- `TestLoad`: batches of 1, 100, 500 events; logs events/s, p50 request latency, append-to-checkpoint time. Use a dedicated entity.
- Any env var unset -> skipped. `TestRealRepo` needs an https remote, so not `pnpm dev` (clone refuses http).
- Re-init with the entity's current witness address, or its witness history restarts.

## Tamper demo

An attacker with Cloudflare account access rewrites one entry in a live repo; the witness email exposes it.

```
set -a && . ./.env && set +a      # plus a wrangler login with Artifacts access
cd go && LEDGER_IT_WITNESS=<inbox> \
  go test -tags integration -count=1 -v -run TestTamperDemo ./cmd/ledger-verify
```

1. Fresh entity `tamper-demo-<id>`, 100 events in 10 seals, witness email for size 100 sent now (log prints its root).
2. Auditor clone + `compare` with that checkpoint: intact.
3. Attacker edits seq 42, recomputes the roots, re-signs checkpoints 50-100 with its own key and adds it to `keys/`.
4. Attacker rewrites history from `seal 40-` and force-pushes with a `wrangler artifacts repos issue-token --scope write` token (Artifacts accepts it).
5. Re-clone: `check` alone passes (the repo trusts the attacker key); `check --keys` with `/.well-known/ledger-keys.json` and `compare --checkpoint <email>` report TAMPERED, first bad seq 40.

- Location granularity is one seal: one held root bounds the edit to 40..49 (pinned keys) / 40..99 (email), never seq 42 itself.
- Record: terminal running the test next to the witness inbox; match the `held ... root` line with the email.
- Each run leaves a permanent broken entity and repo (no more seals; its daily self-check raises `self_check_failed` to `ALERT_EMAIL`). Delete with `wrangler artifacts repos delete entity-<id> --namespace ledger` if wanted (the self-check then reports `check_error`).

## Docs

- `docs/architecture.md`
- `docs/tech-stack.md`
- `docs/connections.md`
- `docs/observability.md`
- `plan/build-plan.md`
