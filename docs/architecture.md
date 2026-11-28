# Architecture

## Components

| Component | Runtime | Responsibility | Status |
|---|---|---|---|
| Ledger Worker | CF Worker | auth, validation, routing, public API | (planned) |
| LedgerDO | Durable Object (SQLite) | per-entity append, Merkle frontier, seal, witness | (planned) |
| Artifacts repo | Cloudflare Artifacts | per-entity git history of entries + checkpoints | (planned) |
| Email witness | Email Service | daily signed checkpoint to witness inbox | (planned) |
| External witness | C2SP tlog-witness | checkpoint cosignatures | (planned) |
| crypto-ts / crypto-go | library | canonical JSON, RFC 6962 Merkle, signed notes | (planned) |
| SDKs (TS, Go) | library | app backend client | (planned) |
| ledger-verify | Go CLI | clone, check, compare, inclusion | (planned) |
| keygen | CLI | ML-DSA-65 + Ed25519 keys | (planned) |

## Layers

```
transport -> service -> core
                 \-> adapter interfaces <- adapters (Artifacts, Email, Secrets, Witness)
```

## Repo layout (per entity)

```
README.md
keys/ledger-mldsa65.pub
keys/ledger-ed25519.pub
keys/keys.json
entries/YYYY/MM/DD/<fromSeq>-<toSeq>.jsonl
checkpoints/<size>
checkpoints/<size>.cosig
checkpoints/latest
```

## Flows

### Write
App -> SDK -> Worker (HMAC) -> LedgerDO.append -> SQLite + frontier (sync txn) -> receipt

### Seal
Alarm -> root -> checkpoint -> sign ML-DSA-65 + Ed25519 -> JSONL + checkpoint -> git push -> mark sealed

### Witness
Daily alarm -> email latest checkpoint -> optional external cosign -> store cosig

### Audit
Admin -> read token -> ledger-verify clone/check/compare -> intact or first bad seq

### Inclusion
App -> inclusion proof + checkpoint -> ledger-verify inclusion

### Key rotation
New key -> Secrets Store -> pubkey to repos -> dual-signed checkpoint -> new key only

### Onboarding
App -> init -> LedgerDO.init -> repo + keys + checkpoint 0 -> witness email

## Decisions

| Decision | Reason |
|---|---|
| SHA-256 Merkle root, not git SHA-1, is the integrity proof | git is transport + UX only |
| Sign per checkpoint, not per entry | ML-DSA-65 sig ~3.3 KB |
| Hybrid ML-DSA-65 + Ed25519 | PQ safety + classical fallback |
| C2SP checkpoint/signed-note format | interop with existing witnesses and tooling |
| One DO + one repo per entity | isolation, scale, per-entity access tokens |
| Outbound IO only in alarm | append latency independent of git/email |
| `hash_only` payload mode | payload residency stays with the app |
