import {
  type Hash32,
  merkleRoot,
  parseCheckpoint,
  toBase64,
  verifyNote,
} from "@pq-ledger/crypto-ts";
import { LATEST_CHECKPOINT } from "../core/repo-files.ts";
import type { SigningKeys } from "../core/signing-keys.ts";
import {
  type CheckpointRow,
  type LedgerStore,
  numericMeta,
  readCheckpoint,
  requireMeta,
} from "./ledger.ts";
import type { RepoHost } from "./repo.ts";

type SelfCheckFault =
  "head_moved" | "latest_mismatch" | "bad_signature" | "root_mismatch";

export interface SelfCheckDeps {
  readonly store: LedgerStore;
  readonly host: RepoHost;
  readonly loadKeys: () => Promise<SigningKeys>;
  readonly selfCheckIntervalMs: number;
  readonly now: () => number;
}

interface SelfCheckResult {
  readonly size: number;
  readonly commitSha: string;
  readonly remoteSha: string | null;
  readonly faults: readonly SelfCheckFault[];
}

export function selfCheckDueAt(store: LedgerStore): number | null {
  return numericMeta(store, "self_check_due_at");
}

// claimed before running like the witness job; an unscheduled ledger is only scheduled, so a fresh init is not checked at once
export function claimSelfCheck(deps: SelfCheckDeps): boolean {
  const { store } = deps;
  // a pending seal or cosign may have landed without being recorded, so HEAD would look moved
  if (
    store.meta("head_sha") === null ||
    store.meta("pending_seal") !== null ||
    store.meta("pending_cosign") !== null
  ) {
    return false;
  }
  const now = deps.now();
  const due = selfCheckDueAt(store);
  if (due !== null && now < due) return false;
  store.setMeta("self_check_due_at", String(now + deps.selfCheckIntervalMs));
  return due !== null;
}

// the latest checkpoint against what clones see: repo HEAD, its checkpoints/latest, the signatures and the stored leaves
export async function runSelfCheck(
  deps: SelfCheckDeps,
): Promise<SelfCheckResult> {
  const { store } = deps;
  const checkpoint = readCheckpoint(store, null);
  const commitSha = requireMeta(store, "head_sha");
  using repo = await deps.host.get(requireMeta(store, "repo_name"));
  const head = await repo.head();
  const remoteSha = head?.commit ?? null;
  const remoteNote =
    head === null ? null : await repo.readFile(head.commit, LATEST_CHECKPOINT);
  const { verifiers } = await deps.loadKeys();
  // ponytail: rehashes every stored leaf, O(size) per run; compare against the frontier when no entries are pending if this gets slow
  const root = merkleRoot(store.leafHashes(checkpoint.size));
  const faults: SelfCheckFault[] = [];
  if (remoteSha !== commitSha) faults.push("head_moved");
  if (remoteNote !== checkpoint.note) faults.push("latest_mismatch");
  if (!(await signedByAll(checkpoint, verifiers))) faults.push("bad_signature");
  if (!sameHash(root, checkpoint.root)) faults.push("root_mismatch");
  return { size: checkpoint.size, commitSha, remoteSha, faults };
}

// ponytail: current keys only; key rotation (planned) must also accept the previous key until the next seal
async function signedByAll(
  checkpoint: CheckpointRow,
  verifiers: SigningKeys["verifiers"],
): Promise<boolean> {
  try {
    const { text, verified } = await verifyNote(checkpoint.note, verifiers);
    const signed = parseCheckpoint(text);
    return (
      verified.length === verifiers.length &&
      signed.size === checkpoint.size &&
      sameHash(signed.root, checkpoint.root)
    );
  } catch {
    // a note that does not parse or verify is the fault being reported
    return false;
  }
}

function sameHash(a: Hash32, b: Hash32): boolean {
  return toBase64(a) === toBase64(b);
}
