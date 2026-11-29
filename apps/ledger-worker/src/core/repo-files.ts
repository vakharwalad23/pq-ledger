import {
  type Hash32,
  type JsonValue,
  type KeysManifest,
  SIGNATURE_ALGORITHMS,
  activeKey,
  canonicalJson,
  toBase64,
  vkeyFileName,
} from "@pq-ledger/crypto-ts";
import { LedgerError } from "./errors.ts";
import type { GitFile } from "./git-tree.ts";

export const MAIN_BRANCH = "main";
export const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
export const LEDGER_BOT_NAME = "ledger-bot";

const KEYS_DIR = "keys";
const ENTRIES_DIR = "entries";
const CHECKPOINTS_DIR = "checkpoints";
export const LATEST_CHECKPOINT = `${CHECKPOINTS_DIR}/latest`;
const COSIG_SUFFIX = ".cosig";
const JSON_INDENT = 2;
const ISO_DATE_LENGTH = "YYYY-MM-DD".length;

const encoder = new TextEncoder();

export interface InitialRepo {
  readonly entityId: string;
  readonly origin: string;
  readonly manifest: KeysManifest;
  // signed note of the size-0 checkpoint
  readonly checkpoint: string;
}

export interface SealContent {
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly root: Hash32;
  // signed note of the checkpoint at size toSeq + 1
  readonly note: string;
  // JSONL of entries fromSeq..toSeq
  readonly entries: Uint8Array;
  // unix ms; names the entries day dir and is the commit time
  readonly sealedAt: number;
}

export interface EntryLine {
  readonly seq: number;
  readonly leafHash: Hash32;
  readonly receivedAt: number;
  // canonical event JSON, null in hash_only mode
  readonly payload: string | null;
}

export function checkpointPath(size: number): string {
  return `${CHECKPOINTS_DIR}/${String(size)}`;
}

// C2SP signature lines from external witnesses over checkpoints/<size>; appended to it, they form a cosigned note
export function cosigPath(size: number): string {
  return `${checkpointPath(size)}${COSIG_SUFFIX}`;
}

// one line per witness name, sorted, so a re-cosign replaces that witness's older line
export function cosigFile(
  existing: string | null,
  lines: readonly string[],
): string {
  const byWitness = new Map<string, string>();
  const previous = existing?.split("\n").filter((line) => line !== "") ?? [];
  for (const line of [...previous, ...lines.map((l) => l.trimEnd())]) {
    byWitness.set(signerName(line), line);
  }
  return [...byWitness]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, line]) => `${line}\n`)
    .join("");
}

export function cosignMessage(
  size: number,
  witnesses: readonly string[],
): string {
  return `cosign size=${String(size)} witnesses=${witnesses.join(",")}`;
}

// a signature line is "<em dash> <name> <base64>"
function signerName(line: string): string {
  return line.split(" ")[1] ?? "";
}

// latest is written from the first commit so readers never special-case an unsealed repo
export function initialRepoFiles(repo: InitialRepo): GitFile[] {
  const { entityId, origin, manifest, checkpoint } = repo;
  const vkeyFiles = SIGNATURE_ALGORITHMS.map(({ alg }) => {
    const entry = activeKey(manifest, alg);
    if (entry === undefined) {
      throw new LedgerError("invalid_config", `keys.json has no ${alg} key`);
    }
    return textFile(`${KEYS_DIR}/${vkeyFileName(alg)}`, `${entry.vkey}\n`);
  });
  return [
    textFile("README.md", readme(entityId, origin)),
    ...vkeyFiles,
    textFile(
      `${KEYS_DIR}/keys.json`,
      `${JSON.stringify(manifest, null, JSON_INDENT)}\n`,
    ),
    textFile(checkpointPath(0), checkpoint),
    textFile(LATEST_CHECKPOINT, checkpoint),
  ];
}

export function sealFiles(seal: SealContent): GitFile[] {
  const { fromSeq, toSeq, note, entries, sealedAt } = seal;
  const range = `${String(fromSeq)}-${String(toSeq)}`;
  return [
    {
      path: `${ENTRIES_DIR}/${utcDayDir(sealedAt)}/${range}.jsonl`,
      content: entries,
    },
    textFile(checkpointPath(toSeq + 1), note),
    textFile(LATEST_CHECKPOINT, note),
  ];
}

export function sealMessage(seal: SealContent): string {
  const { fromSeq, toSeq, root } = seal;
  return `seal ${String(fromSeq)}-${String(toSeq)} size=${String(toSeq + 1)} root=${toBase64(root)}`;
}

// YYYY/MM/DD in UTC, so the path does not depend on the deployment's time zone
function utcDayDir(ms: number): string {
  return new Date(ms)
    .toISOString()
    .slice(0, ISO_DATE_LENGTH)
    .replaceAll("-", "/");
}

// one JCS line per entry: same format in both payload modes, and leafHash(UTF-8(canonicalJson(event))) re-derives leaf_hash
export function entriesFile(entries: readonly EntryLine[]): Uint8Array {
  const lines = entries.map(({ seq, leafHash, receivedAt, payload }) => {
    const line: Record<string, JsonValue> = {
      seq,
      leaf_hash: toBase64(leafHash),
      received_at: receivedAt,
    };
    // payload was canonicalized at append, so it parses back to the hashed event
    if (payload !== null) line.event = JSON.parse(payload) as JsonValue;
    return `${canonicalJson(line)}\n`;
  });
  return encoder.encode(lines.join(""));
}

function readme(entityId: string, origin: string): string {
  const vkeys = SIGNATURE_ALGORITHMS.map(
    ({ alg }) => `\`${KEYS_DIR}/${vkeyFileName(alg)}\``,
  ).join(", ");
  return `# Ledger ${entityId}

Append-only audit ledger for entity \`${entityId}\`, written only by ${LEDGER_BOT_NAME}.

- Checkpoint origin: \`${origin}\`
- Checkpoints: C2SP signed notes over an RFC 9162 SHA-256 Merkle root, signed with ML-DSA-65 and Ed25519

## Layout

- \`${CHECKPOINTS_DIR}/<size>\`: signed checkpoint covering entries 0 to size-1
- \`${LATEST_CHECKPOINT}\`: newest checkpoint
- \`entries/YYYY/MM/DD/<from>-<to>.jsonl\`: entries sealed by one checkpoint
- \`${KEYS_DIR}/keys.json\`: every signing key ever used, append-only
- ${vkeys}: active verifier keys

## Verify

1. Verify \`${LATEST_CHECKPOINT}\` against the keys in \`${KEYS_DIR}/keys.json\`.
2. Recompute the Merkle root from \`entries/\` and compare it with the checkpoint.
3. Compare the checkpoint with a copy held by a witness.

\`ledger-verify\` runs these checks.
`;
}

function textFile(path: string, content: string): GitFile {
  return { path, content: encoder.encode(content) };
}
