# Tech Stack

Entry format: see `.claude/skills/log-dependency/SKILL.md`.

## Platform

### Cloudflare Workers
| Field | Value |
|---|---|
| Kind | CF product |
| Version | compatibility_date 2026-11-28 |
| Used in | apps/ledger-worker |
| Why | edge API, bindings to DO/Artifacts/Email/Secrets |
| How used | fetch handler, RPC to DO |
| Alternatives considered | none (platform choice) |
| What breaks if changed | everything runtime-side |
| Status | GA, Workers Paid |
| Added | 2026-11-28 |

### Durable Objects (SQLite backend)
| Field | Value |
|---|---|
| Kind | CF product |
| Version | migration tag `v1` (`new_sqlite_classes: [LedgerDO]`) |
| Used in | apps/ledger-worker (LedgerDO) |
| Why | single-writer per entity, strong ordering, alarms |
| How used | binding `LEDGER`, `idFromName(entity_id)`; `ctx.storage.sql` schema in `blockConcurrencyWhile`, append in `transactionSync`; single alarm (`getAlarm`/`setAlarm`) drives the seal job, never throws |
| Alternatives considered | D1 (no per-entity single writer) |
| What breaks if changed | seq ordering guarantees |
| Status | GA |
| Added | 2026-11-28 |

### Cloudflare Artifacts
| Field | Value |
|---|---|
| Kind | CF product |
| Version | namespace `ledger`; local simulator needs wrangler >= 4.163.0 and git >= 2.32 |
| Used in | apps/ledger-worker, go/cmd/ledger-verify (`git clone` with a read token; `TestTamperDemo` force-push with a write token) |
| Why | per-entity git repos, scoped tokens, git clone for auditors |
| How used | binding `ARTIFACTS`: `init` uses create (ALREADY_EXISTS -> get), revokeToken (creation token), info (remote), log (HEAD), readFile (adopt checkpoint 0), createToken("write", 300) per push; readTree for seal base trees; self-check: get, log (HEAD), readFile (`checkpoints/latest`); writes via raw receive-pack `POST <remote>/git-receive-pack` with `Bearer` write token; Worker token service: get (never creates), info (remote), createToken("read", ttl), listTokens, revokeToken(id) |
| Alternatives considered | R2 + custom format |
| What breaks if changed | repo layout, auditor workflow |
| Status | open beta; Workers Paid required (deploy fails 10403 on Free); namespace created implicitly with first repo; no jurisdiction option; prod push from deployed DO proven 2026-11-28 (create ~1.2 s, push ~60-290 ms); local simulator push proven 2026-11-29; local simulator runs in vitest (create, ALREADY_EXISTS, log, readFile, push all exercised by `test/provision.test.ts`; read token create/list/revoke and get on a missing repo (`NOT_FOUND`) by `test/api.test.ts`); read token as `Authorization: Bearer` extraHeader for `git clone` proven on prod 2026-11-29 (temp repo via `wrangler artifacts repos create` / `issue-token` / `delete`; no-token and bad-token clones rejected with 401); v0.2.0 prod smoke 2026-11-29: `init` -> `entity-smoke-v020`, batch append, seal in 7 s, audit token clone + `ledger-verify` check/compare/inclusion intact, revoked token -> 403, `_admin` ledger sealed 2 entries; non-fast-forward push accepted with a repo write token (`git push --force`, `forced update`) on prod 2026-11-29 (S13 tamper demo): repo history is not append-only, only the signed checkpoints and witness copies are |
| Added | 2026-11-28 |

### Email Service
| Field | Value |
|---|---|
| Kind | CF product |
| Version | `send_email` binding |
| Used in | apps/ledger-worker |
| Why | witness checkpoint delivery |
| How used | binding `EMAIL`, `env.EMAIL.send({ from: WITNESS_FROM, to, subject, text })` (builder form, no raw MIME) from the LedgerDO witness job, `resendWitness` and alert emails to `ALERT_EMAIL`; vars `WITNESS_FROM` (must be in `allowed_sender_addresses`), `VERIFY_URL` (link in the email body), `WITNESS_EMAIL_HOUR` + `WITNESS_TZ` (daily run) |
| Alternatives considered | third-party SMTP API |
| What breaks if changed | witness delivery, alert emails |
| Status | open beta; `wrangler email sending enable <domain>`, DNS records added manually from `dns get`; local simulator (miniflare send_email worker) accepts the builder form in vitest; post-acceptance bounces are not reported to the binding; prod delivery of the ~4.4 KB ML-DSA signature line not yet checked |
| Added | 2026-11-28 |

### Secrets Store
| Field | Value |
|---|---|
| Kind | CF product |
| Version | `secrets_store_secrets` bindings |
| Used in | apps/ledger-worker |
| Why | signing keys and HMAC secret off code and DO storage |
| How used | one binding per secret, `await env.X.get()` at call time (Worker: `API_HMAC_SECRET`, `ADMIN_TOKEN` per authenticated request, `KEYS_JSON` per `/.well-known/ledger-keys.json`; empty value fails closed with `invalid_config`); `KEYS_JSON` holds keygen `keys/keys.json` next to the two private JWKs; values piped from file into `wrangler secrets-store secret create` (`--remote` for prod, omit for local) |
| Alternatives considered | wrangler secrets |
| What breaks if changed | signing, auth |
| Status | open beta; 64 KB per secret, 100 secrets and 1 store per account (`default_secrets_store`); 5 bindings; prod `KEYS_JSON` secret not yet created |
| Added | 2026-11-28 |

### Workers Logs
| Field | Value |
|---|---|
| Kind | CF product |
| Version | `observability: { enabled: true }` in wrangler.jsonc (head sampling default 1) |
| Used in | apps/ledger-worker |
| Why | stores the Worker and LedgerDO JSON log lines; metrics are queries over their fields |
| How used | `logger.ts` writes one JSON object per `console.<level>` line; fields extracted per key; Query Builder for metrics (see `docs/observability.md`) |
| Alternatives considered | Workers Analytics Engine (extra binding + writes; logs already carry the numbers); Logpush (planned, long-term retention) |
| What breaks if changed | no operational logs or metric queries; alerts still emailed by the DO |
| Status | GA; set in config from S11, deployed with version `18b9c0b3`, 2026-11-29 (dashboard setting not read back) |
| Added | 2026-11-29 |

### Workers Rate Limiting
| Field | Value |
|---|---|
| Kind | CF product |
| Version | `ratelimits` binding `ENTITY_RATE_LIMIT`, `namespace_id` `1001`, simple 100 requests / 10 s |
| Used in | apps/ledger-worker |
| Why | per-entity rate limit on backend routes (build plan step 11) |
| How used | `env.ENTITY_RATE_LIMIT.limit({ key: entity_id })` after auth on backend routes; `success: false` -> 429 `rate_limited`; admin and public routes not limited |
| Alternatives considered | counter in LedgerDO (adds a DO hop and storage write per request) |
| What breaks if changed | 429 behavior; limits are per Cloudflare location and eventually consistent, not an exact global count |
| Status | GA; period must be 10 or 60 s; miniflare simulates it in vitest (`test/api.test.ts` sees 429 after 100 requests) |
| Added | 2026-11-29 |

### Compat flag: webcrypto_modern_algorithms
| Field | Value |
|---|---|
| Kind | compat flag |
| Version | opt-in, no default date |
| Used in | apps/ledger-worker |
| Why | native ML-DSA-65 and ML-DSA-44 in Web Crypto, JWK `kty: AKP` |
| How used | `crypto.subtle.importKey("jwk", ..., "ML-DSA-65")`, `sign`; `"ML-DSA-44"` `verify` for external witness cosignatures (S14) |
| Alternatives considered | WASM ML-DSA |
| What breaks if changed | checkpoint signing; ML-DSA-44 witness cosignature checks |
| Status | opt-in; Node-exported keygen JWKs verified to import and sign in workerd; ML-DSA-44 verify confirmed in workerd tests (Node 24 marks it experimental) |
| Added | 2026-11-28 |

### Compat flag: nodejs_compat
| Field | Value |
|---|---|
| Kind | compat flag |
| Version | - |
| Used in | apps/ledger-worker (and packages/crypto-ts when bundled into it) |
| Why | sync `node:crypto` `createHash` for crypto-ts Merkle hashing inside `transactionSync`; git push module: `createHash("sha1")`, `node:zlib` `deflateSync`, `node:buffer` |
| How used | enabled in wrangler.jsonc |
| Alternatives considered | Web Crypto `digest` (async, cannot run in `transactionSync`) |
| What breaks if changed | crypto-ts hashing in the Worker; git push module |
| Status | GA |
| Added | 2026-11-28 |

## Runtime and tooling

### Node.js
| Field | Value |
|---|---|
| Kind | runtime |
| Version | >= 24 (`engines`), dev on 24.17.0 |
| Used in | tools/keygen, packages/crypto-ts + packages/sdk-ts tests |
| Why | runs `.ts` directly (type stripping), Web Crypto ML-DSA-65 + Ed25519, `node:crypto` sync SHA-256, `node --test` |
| How used | `node src/main.ts`, `node --test`; crypto-ts imports `node:crypto` `createHash` |
| Alternatives considered | tsx/ts-node (extra dep), Worker-local keygen |
| What breaks if changed | Node < 24.7 has no ML-DSA in Web Crypto; ML-DSA is still experimental (warning suppressed) |
| Status | GA (ML-DSA experimental) |
| Added | 2026-11-28 |

### pnpm
| Field | Value |
|---|---|
| Kind | tool |
| Version | 10.33.0 (`packageManager`) |
| Used in | repo root |
| Why | workspaces, strict node_modules |
| How used | `pnpm-workspace.yaml`; `includeWorkspaceRoot` so `pnpm -r lint` runs root lint; `onlyBuiltDependencies: esbuild, workerd` |
| Alternatives considered | npm workspaces |
| What breaks if changed | install, recursive scripts |
| Status | GA |
| Added | 2026-11-28 |

### wrangler
| Field | Value |
|---|---|
| Kind | tool |
| Version | 4.169.0 |
| Used in | apps/ledger-worker; go/cmd/ledger-verify `TestTamperDemo` (via `pnpm exec`) |
| Why | dev, deploy, `wrangler types` for `Env` |
| How used | `wrangler types --strict-vars=false` in `typecheck`; output gitignored; `artifacts repos issue-token --scope write --ttl 300 --json` mints the tamper demo's attacker token (`plaintext`; no revoke command, TTL bounds it) |
| Alternatives considered | cf CLI |
| What breaks if changed | Artifacts local simulator needs >= 4.163.0 |
| Status | GA |
| Added | 2026-11-28 |

### git (CLI)
| Field | Value |
|---|---|
| Kind | tool |
| Version | >= 2.32, dev on 2.53.0 |
| Used in | apps/ledger-worker tests, Artifacts local simulator, go/cmd/ledger-verify `clone` (runtime, auditor machine) and its tests |
| Why | real git as oracle for objects, pack and receive-pack; auditors clone with the git they have |
| How used | worker tests: `mktree`, `hash-object`, `receive-pack --stateless-rpc`, `fsck --strict` in temp bare repos; ledger-verify: `git clone --quiet` + `rev-parse HEAD`, token as `http.extraHeader` via `GIT_CONFIG_*` env, `GIT_ASKPASS=` + empty `credential.helper` so a rejected token fails |
| Alternatives considered | fixed byte vectors only (would not catch protocol drift); go-git for clone (large dependency tree for one call) |
| What breaks if changed | worker tests and `ledger-verify clone` fail without git on PATH (`check`/`compare` work on any checkout) |
| Status | GA |
| Added | 2026-11-28 |

### TypeScript
| Field | Value |
|---|---|
| Kind | tool |
| Version | 6.0.3 |
| Used in | all TS packages (`tsconfig.base.json`) |
| Why | strict typing; `erasableSyntaxOnly` so Node can strip types |
| How used | `tsc` (noEmit) per package; ledger-worker sets `resolveJsonModule` so tests import `testdata/vectors/*.json` |
| Alternatives considered | 7.0.2 (typescript-eslint supports `<6.1` only) |
| What breaks if changed | typescript-eslint peer range |
| Status | GA |
| Added | 2026-11-28 |

### ESLint + typescript-eslint
| Field | Value |
|---|---|
| Kind | tool |
| Version | eslint 10.16.0, typescript-eslint 8.74.0 |
| Used in | repo root `eslint.config.js` |
| Why | `strictTypeChecked`, incl. `no-floating-promises` |
| How used | `pnpm -r lint`; `node:test` `test()` allowed as known-safe call |
| Alternatives considered | Biome (no type-aware floating promise rule) |
| What breaks if changed | lint gate |
| Status | GA |
| Added | 2026-11-28 |

### Prettier
| Field | Value |
|---|---|
| Kind | tool |
| Version | 3.10.1 |
| Used in | repo root |
| Why | formatting gate |
| How used | `prettier --check .`; `*.md` and lockfile ignored |
| Alternatives considered | none |
| What breaks if changed | formatting diffs |
| Status | GA |
| Added | 2026-11-28 |

### @types/node
| Field | Value |
|---|---|
| Kind | library |
| Version | 24.19.4 |
| Used in | packages/crypto-ts, packages/sdk-ts, tools/keygen, apps/ledger-worker (alongside generated workers types) |
| Why | Node + Web Crypto types matching Node 24 |
| How used | `"types": ["node"]` |
| Alternatives considered | none |
| What breaks if changed | typecheck |
| Status | GA |
| Added | 2026-11-28 |

### vitest
| Field | Value |
|---|---|
| Kind | tool |
| Version | 4.1.12 |
| Used in | apps/ledger-worker (`test/`, `vitest.config.ts`) |
| Why | runner required by the Workers test plugin |
| How used | `vitest run` after `node --test` in the worker `test` script; `include: test/**/*.test.ts` keeps node tests out |
| Alternatives considered | 5.1.2 (released 2026-11-25, too new); `node --test` alone (cannot run workerd) |
| What breaks if changed | plugin peer range `^4.1.0 \|\| ^5.0.0` |
| Status | GA |
| Added | 2026-11-29 |

### @cloudflare/vitest-plugin
| Field | Value |
|---|---|
| Kind | tool |
| Version | 1.10.0 (miniflare 5.20261127.0-beta, same as wrangler 4.169.0) |
| Used in | apps/ledger-worker DO tests |
| Why | runs LedgerDO in workerd with real SQLite, `transactionSync` and RPC |
| How used | `cloudflareTest({ wrangler: { configPath }, miniflare: { bindings: { KEY_NAME } } })` loads the full wrangler config, `KEY_NAME` overridden with the `signed-note.json` test key name; `env` from `cloudflare:workers`, `runInDurableObject` from `cloudflare:test`; types via `@cloudflare/vitest-plugin/types`; local secrets seeded with `adminSecretsStore` from `cloudflare:test`; alarms run with `runDurableObjectAlarm` |
| Alternatives considered | `@cloudflare/vitest-pool-workers` 0.23.0 (deprecated rename, bundles wrangler 4.124 / older miniflare); `node:sqlite` shim (not workerd) |
| What breaks if changed | DO tests; wrap RPC calls in `Promise.resolve` before `expect().rejects`, or property reads on the `RpcPromise` proxy start pipelined calls whose rejections fail the run as unhandled; an alarm set to now fires on its own in tests, so assert its effect (`vi.waitFor`), not `getAlarm` |
| Status | GA (miniflare dependency is a beta build) |
| Added | 2026-11-29 |

### Go
| Field | Value |
|---|---|
| Kind | runtime |
| Version | toolchain 1.26 (dev on 1.26.0); `go/go.mod` declares `go 1.25.0` (`go mod init` default, circl minimum) |
| Used in | go/ (single module `github.com/vakharwalad23/pq-ledger/go`) |
| Why | verifier CLI and Go SDK need a native, byte-identical port of crypto-ts |
| How used | `cd go && go vet ./... && go test -race ./...`; ledger-verify uses stdlib only: `flag`, `io/fs` (`os.DirFS`; `testing/fstest` in tests), `os/exec`, `log/slog` JSON |
| Alternatives considered | none (Go is the verifier language) |
| What breaks if changed | `go.mod` go line < 1.25 breaks circl (go/sdk `crypto/rand.Text` needs >= 1.24, `strings.SplitSeq` >= 1.24); 1.26-only APIs (`errors.AsType`) do not build under the 1.25 go line; stdlib `crypto/mldsa` not public in 1.26 |
| Status | GA |
| Added | 2026-11-29 |

### staticcheck
| Field | Value |
|---|---|
| Kind | tool |
| Version | honnef.co/go/tools v0.8.2 |
| Used in | go/ |
| Why | Go lint required by clean-code and go rules |
| How used | `cd go && go run honnef.co/go/tools/cmd/staticcheck@v0.8.2 ./...` (not in go.mod; a binary built with Go < 1.25 cannot load the module) |
| Alternatives considered | golangci-lint (not installed, more config) |
| What breaks if changed | lint findings only |
| Status | GA |
| Added | 2026-11-29 |

## Libraries

### github.com/cloudflare/circl
| Field | Value |
|---|---|
| Kind | library |
| Version | v1.6.5 (pinned in go/go.mod) |
| Used in | go/crypto |
| Why | ML-DSA-65 (FIPS 204) in Go; stdlib has only `crypto/internal/fips140/mldsa` in Go 1.26 |
| How used | `sign/mldsa/mldsa65`: `PublicKey.UnmarshalBinary`, `Verify(pk, msg, nil, sig)`, `NewKeyFromSeed` (JWK `priv` seed), `SignTo(..., randomized=true)`; empty context, pure ML-DSA; `sign/mldsa/mldsa44` `Verify` for witness cosignatures (type 0x06, S14) |
| Alternatives considered | stdlib `crypto/mldsa` (not exposed yet), `x/mod/sumdb/note` for notes (drops duplicate signatures, loose base64) |
| What breaks if changed | Go ML-DSA-65 sign/verify and ML-DSA-44 cosignature verify; swap to stdlib when public, keep the shared vectors green |
| Status | GA |
| Added | 2026-11-29 |

### golang.org/x/sys
| Field | Value |
|---|---|
| Kind | library |
| Version | v0.47.0 (indirect) |
| Used in | go/ (via circl `simd/keccakf1600`) |
| Why | circl CPU feature detection |
| How used | not imported directly |
| Alternatives considered | none (transitive) |
| What breaks if changed | circl build |
| Status | GA |
| Added | 2026-11-29 |

### github.com/transparency-dev/formats
| Field | Value |
|---|---|
| Kind | library (test-only) |
| Version | v0.1.1 (pinned in go/go.mod) |
| Used in | go/crypto `cosignature_test.go`, go/cmd/ledger-verify `cosig_test.go` |
| Why | reference C2SP tlog-cosignature implementation (what deployed witnesses run); no live witness has our origins, so it is the interop oracle |
| How used | `note.NewSignerForCosignatureV1`, `GenerateMLDSAKey`, `VKeyToCosignatureV1` sign `testdata/vectors/cosignature.json` and test witnesses; `NewVerifierForCosignatureV1` re-verifies the vector |
| Alternatives considered | spec-only vectors (a shared misreading in TS and Go would pass) |
| What breaks if changed | `UPDATE_VECTORS=1` regeneration and the oracle checks; product code never imports it |
| Status | v0.x |
| Added | 2026-11-29 |

### golang.org/x/mod
| Field | Value |
|---|---|
| Kind | library (test-only) |
| Version | v0.36.0 |
| Used in | go/crypto `cosignature_test.go`, go/cmd/ledger-verify `cosig_test.go` |
| Why | `sumdb/note` drives the formats signers and verifiers |
| How used | `note.GenerateKey`, `note.Sign`, `note.Open`, `note.VerifierList` |
| Alternatives considered | none (formats API takes x/mod note types) |
| What breaks if changed | cosignature oracle tests |
| Status | GA |
| Added | 2026-11-29 |

### filippo.io/mldsa
| Field | Value |
|---|---|
| Kind | library (indirect, test-only) |
| Version | v0.0.0-20260215214346-43d0283efc3e |
| Used in | go/ via transparency-dev/formats |
| Why | formats' ML-DSA-44 cosignatures |
| How used | not imported directly |
| Alternatives considered | none (transitive) |
| What breaks if changed | formats build in tests |
| Status | pre-release |
| Added | 2026-11-29 |

### golang.org/x/crypto
| Field | Value |
|---|---|
| Kind | library (indirect, test-only) |
| Version | v0.54.0 |
| Used in | go/ via transparency-dev/formats (`cryptobyte`) |
| Why | formats encodes the ML-DSA-44 CosignedSubtree with cryptobyte |
| How used | not imported directly |
| Alternatives considered | none (transitive) |
| What breaks if changed | formats build in tests |
| Status | GA |
| Added | 2026-11-29 |


## Change log

| Date | Item | Action | Version | Reason |
|---|---|---|---|---|
| 2026-11-28 | Cloudflare Workers | added | - -> compat 2026-11-28 | ledger-worker |
| 2026-11-28 | Durable Objects | added | - -> migration v1 | LedgerDO binding |
| 2026-11-28 | Artifacts | added | - -> binding | per-entity repos |
| 2026-11-28 | Email Service | added | - -> send_email | witness email |
| 2026-11-28 | Secrets Store | added | - -> 4 bindings | keys, HMAC, admin token |
| 2026-11-28 | webcrypto_modern_algorithms | added | - -> on | ML-DSA-65 |
| 2026-11-28 | nodejs_compat | added | - -> on | isomorphic-git |
| 2026-11-28 | Node.js | added | - -> >=24 | keygen, tests |
| 2026-11-28 | pnpm | added | - -> 10.33.0 | workspace |
| 2026-11-28 | wrangler | added | - -> 4.169.0 | worker tooling |
| 2026-11-28 | TypeScript | added | - -> 6.0.3 | typecheck |
| 2026-11-28 | eslint, typescript-eslint | added | - -> 10.16.0, 8.74.0 | lint |
| 2026-11-28 | prettier | added | - -> 3.10.1 | format |
| 2026-11-28 | @types/node | added | - -> 24.19.4 | Node types |
| 2026-11-28 | nodejs_compat | new use | on | crypto-ts sync SHA-256 via `node:crypto` |
| 2026-11-28 | isomorphic-git | dropped (planned) | - | raw receive-pack, zero deps (S03) |
| 2026-11-28 | nodejs_compat | new use | on | git push: sha1, `node:zlib` deflate |
| 2026-11-28 | @types/node | new use | 24.19.4 | ledger-worker `types: ["node"]` |
| 2026-11-28 | git (CLI) | added | - -> >=2.32 | worker test oracle |
| 2026-11-29 | Go | added | - -> 1.26 (module go 1.25.0) | go/crypto |
| 2026-11-29 | github.com/cloudflare/circl | added | - -> v1.6.5 | Go ML-DSA-65 |
| 2026-11-29 | golang.org/x/sys | added | - -> v0.47.0 | indirect via circl |
| 2026-11-29 | staticcheck | added | - -> v0.8.2 | Go lint via go run |
| 2026-11-29 | vitest | added | - -> 4.1.12 | worker DO tests |
| 2026-11-29 | @cloudflare/vitest-plugin | added | - -> 1.10.0 | DO tests in workerd |
| 2026-11-29 | @pq-ledger/crypto-ts | new use | workspace | ledger-worker imports crypto-ts (LedgerDO append, proofs) |
| 2026-11-29 | Secrets Store | upgraded | 4 -> 5 bindings | `KEYS_JSON` manifest for `init` |
| 2026-11-29 | Artifacts | new use | binding | `init`: create/get/revokeToken/info/log/readFile/createToken |
| 2026-11-29 | var GIT_AUTHOR_EMAIL | added | - -> `ledger@dhruvvakharwala.dev` | ledger-bot commit author email |
| 2026-11-29 | TypeScript | config | resolveJsonModule on (ledger-worker) | tests import shared vectors |
| 2026-11-29 | @cloudflare/vitest-plugin | config | KEY_NAME override, local secrets seeding | DO-level `init` test |
| 2026-11-29 | Durable Objects | new use | alarms | seal job (S06) |
| 2026-11-29 | @cloudflare/vitest-plugin | config | `adminSecretsStore`, `runDurableObjectAlarm` | replace internal secrets method; alarm tests |
| 2026-11-29 | var WITNESS_FROM | added | - -> `ledger@dhruvvakharwala.dev` | witness email sender |
| 2026-11-29 | var VERIFY_URL | added | - -> `https://ledger.dhruvvakharwala.dev/verify` | verify link in witness email (route planned, S08) |
| 2026-11-29 | Email Service | new use | send_email builder | witness job + resend (S07) |
| 2026-11-29 | Workers Rate Limiting | added | - -> `ENTITY_RATE_LIMIT` 100 / 10 s | per-entity limit on backend routes (S08) |
| 2026-11-29 | var ADMIN_WITNESS_EMAIL | added | - -> `ledger@dhruvvakharwala.dev` | witness inbox of the `_admin` token ledger |
| 2026-11-29 | zod | dropped (planned) | - | hand-written envelope guards in `core/envelope.ts`, no dep (S08) |
| 2026-11-29 | Artifacts | new use | binding | Worker token service: read token create, listTokens, revokeToken |
| 2026-11-29 | Secrets Store | new use | `API_HMAC_SECRET`, `ADMIN_TOKEN` | Worker auth (S08) |
| 2026-11-29 | @pq-ledger/sdk-ts | added | - -> workspace | TS client SDK; ledger-worker devDependency for the workerd round-trip test (S09) |
| 2026-11-29 | @pq-ledger/crypto-ts | new use | workspace | sdk-ts imports `dataHash`, `canonicalJson`, contract types |
| 2026-11-29 | Go | new use | stdlib only | go/sdk: `net/http`, `crypto/hmac`, `crypto/rand.Text`, `math/rand/v2` (S09) |
| 2026-11-29 | git (CLI) | new use | >=2.32 | ledger-verify `clone` runtime dependency (S10) |
| 2026-11-29 | Go | new use | stdlib only | go/cmd/ledger-verify: `log/slog`, `flag`, `io/fs`, `os/exec` (S10) |
| 2026-11-29 | Artifacts | new use | git clone | read token as Bearer extraHeader, checked on prod (S10) |
| 2026-11-29 | wrangler | new use | 4.169.0 | `artifacts repos create` / `issue-token` / `delete` for the S10 clone check |
| 2026-11-29 | Workers Logs | added | unset -> `observability.enabled` | explicit log storage; metrics as log queries (S11) |
| 2026-11-29 | var ALERT_EMAIL | added | - -> `ledger@dhruvvakharwala.dev` | operator inbox for LedgerDO alerts (S11) |
| 2026-11-29 | var ALERT_SEAL_FAILS | added | - -> `3` | consecutive failed seal runs that raise `seal_failing` (S11) |
| 2026-11-29 | var ALERT_BACKLOG | added | - -> `1000` | unsealed entries above which `backlog` is raised (S11) |
| 2026-11-29 | var SELF_CHECK_INTERVAL_MS | added | - -> `86400000` | daily self-check of the latest checkpoint vs repo HEAD (S11) |
| 2026-11-29 | Email Service | new use | send_email builder | alert email on raised alerts (S11) |
| 2026-11-29 | Artifacts | new use | binding | self-check: get, log (HEAD), readFile (`checkpoints/latest`) (S11) |
| 2026-11-29 | wrangler | new use | 4.169.0 | `artifacts repos issue-token --scope write` for the S13 tamper demo |
| 2026-11-29 | Artifacts | new use | git push --force | write-token force push accepted on prod (S13 tamper demo) |
| 2026-11-29 | github.com/transparency-dev/formats | added | - -> v0.1.1 | test-only tlog-cosignature reference oracle (S14) |
| 2026-11-29 | golang.org/x/mod | added | - -> v0.36.0 | test-only, `sumdb/note` for the formats oracle (S14) |
| 2026-11-29 | filippo.io/mldsa | added | - -> v0.0.0-20260215214346-43d0283efc3e | indirect via formats (S14) |
| 2026-11-29 | golang.org/x/crypto | added | - -> v0.54.0 | indirect via formats (S14) |
| 2026-11-29 | github.com/cloudflare/circl | new use | v1.6.5 | `mldsa44` verify for witness cosignatures (S14) |
| 2026-11-29 | webcrypto_modern_algorithms | new use | opt-in | ML-DSA-44 verify for witness cosignatures (S14) |
| 2026-11-29 | var EXTERNAL_WITNESSES | added | - -> `""` (off) | JSON list of C2SP tlog witnesses `{ url, vkey }` (S14) |
| 2026-11-29 | prod environment | removed | v1.0.0 -> - | Worker, custom domain, DO data, Artifacts repos, Secrets Store secrets and `ledger@` routing rule deleted after live tests; empty Artifacts namespace `ledger` and Email Sending kept |
