import {
  type KeysManifest,
  SIGNATURE_ALGORITHMS,
  activeKey,
  vkeyFileName,
} from "@pq-ledger/crypto-ts";
import { LedgerError } from "./errors.ts";
import type { GitFile } from "./git-tree.ts";

export const MAIN_BRANCH = "main";
export const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
export const LEDGER_BOT_NAME = "ledger-bot";

const KEYS_DIR = "keys";
const CHECKPOINTS_DIR = "checkpoints";
const LATEST_CHECKPOINT = `${CHECKPOINTS_DIR}/latest`;
const JSON_INDENT = 2;

const encoder = new TextEncoder();

export interface InitialRepo {
  readonly entityId: string;
  readonly origin: string;
  readonly manifest: KeysManifest;
  // signed note of the size-0 checkpoint
  readonly checkpoint: string;
}

export function checkpointPath(size: number): string {
  return `${CHECKPOINTS_DIR}/${String(size)}`;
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
