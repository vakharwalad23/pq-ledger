import {
  type Hash32,
  consistencyProof,
  cosignerFromVkey,
  verifyCosignature,
} from "@pq-ledger/crypto-ts";
import { LedgerError } from "../core/errors.ts";
import { cosigFile, cosigPath, cosignMessage } from "../core/repo-files.ts";
import {
  type PendingCosign,
  encodeCosignedSizes,
  encodePendingCosign,
  parseCosignedSizes,
  parsePendingCosign,
} from "../core/seal-state.ts";
import {
  type AddCheckpointReply,
  addCheckpointBody,
} from "../core/witness-protocol.ts";
import type { PushLog } from "./git-push.ts";
import {
  type CheckpointRow,
  type LedgerStore,
  recordedHead,
  requireMeta,
} from "./ledger.ts";
import type { RepoHead, RepoHost } from "./repo.ts";
import { type SealPushDeps, pushFiles } from "./seal-push.ts";

const encoder = new TextEncoder();

export interface ExternalWitness {
  // the cosigner name in vkey and signature lines
  readonly name: string;
  // submission prefix; add-checkpoint is POSTed under it
  readonly url: string;
  readonly vkey: string;
}

export type AddCheckpoint = (
  url: string,
  body: string,
) => Promise<AddCheckpointReply>;

export interface CosignDeps extends SealPushDeps {
  readonly store: LedgerStore;
  readonly host: RepoHost;
  readonly witnesses: readonly ExternalWitness[];
  readonly addCheckpoint: AddCheckpoint;
}

export type CosignResult =
  | { readonly witness: string; readonly oldSize: number }
  | { readonly witness: string; readonly error: unknown };

export interface CosignRun {
  readonly size: number;
  readonly results: readonly CosignResult[];
}

export interface CosignPushed {
  readonly size: number;
  readonly witnesses: readonly string[];
  readonly head: RepoHead;
}

// asks every witness behind the latest checkpoint to cosign it; new lines are saved as a pending cosign commit
export async function collectCosignatures(
  deps: CosignDeps,
): Promise<CosignRun | null> {
  const { store } = deps;
  if (
    deps.witnesses.length === 0 ||
    store.meta("head_sha") === null ||
    store.meta("pending_seal") !== null ||
    store.meta("pending_cosign") !== null
  ) {
    return null;
  }
  const checkpoint = store.checkpoint(null);
  if (checkpoint === null) return null;
  const sizes = parseCosignedSizes(store.meta("cosigned_sizes"));
  const behind = deps.witnesses.filter(
    ({ name }) => (sizes.get(name) ?? -1) < checkpoint.size,
  );
  if (behind.length === 0) return null;

  const leaves = store.leafHashes(checkpoint.size);
  const results: CosignResult[] = [];
  const lines: string[] = [];
  const cosigned: string[] = [];
  for (const witness of behind) {
    const knownSize = sizes.get(witness.name) ?? 0;
    try {
      const { line, oldSize } = await requestCosignature(
        deps,
        witness,
        knownSize,
        checkpoint,
        leaves,
      );
      lines.push(line);
      cosigned.push(witness.name);
      results.push({ witness: witness.name, oldSize });
    } catch (error) {
      results.push({ witness: witness.name, error });
    }
  }
  if (lines.length > 0) {
    await savePendingCosign(deps, checkpoint.size, lines, cosigned);
  }
  return { size: checkpoint.size, results };
}

// pushes the saved cosign commit; a retry after a lost reply rebuilds the same SHA and is recognized as landed
export async function pushPendingCosign(
  deps: CosignDeps,
  log: PushLog,
): Promise<CosignPushed | null> {
  const { store } = deps;
  const saved = store.meta("pending_cosign");
  if (saved === null) return null;
  const cosign = parsePendingCosign(saved);
  using repo = await deps.host.get(requireMeta(store, "repo_name"));
  const head = await pushFiles(
    repo,
    recordedHead(store),
    {
      files: [
        { path: cosigPath(cosign.size), content: encoder.encode(cosign.file) },
      ],
      at: cosign.at,
      message: cosignMessage(cosign.size, cosign.witnesses),
    },
    deps,
    (level, event, fields) => {
      log(level, event, { size: cosign.size, ...fields });
    },
  );
  store.transaction(() => {
    const sizes = new Map(parseCosignedSizes(store.meta("cosigned_sizes")));
    for (const name of cosign.witnesses) sizes.set(name, cosign.size);
    store.setMeta("cosigned_sizes", encodeCosignedSizes(sizes));
    store.setMeta("head_sha", head.commit);
    store.setMeta("head_tree", head.tree);
    store.deleteMeta("pending_cosign");
  });
  return { size: cosign.size, witnesses: cosign.witnesses, head };
}

// one retry on 409: the witness names the size it holds, and the proof is rebuilt from there
async function requestCosignature(
  deps: CosignDeps,
  witness: ExternalWitness,
  knownSize: number,
  checkpoint: CheckpointRow,
  leaves: readonly Hash32[],
): Promise<{ line: string; oldSize: number }> {
  const cosigner = await cosignerFromVkey(witness.vkey);
  const text = noteText(checkpoint.note);
  let oldSize = knownSize;
  for (let attempt = 1; ; attempt += 1) {
    const proof = consistencyProof(leaves, oldSize, checkpoint.size);
    const reply = await deps.addCheckpoint(
      witness.url,
      addCheckpointBody(oldSize, proof, checkpoint.note),
    );
    switch (reply.kind) {
      case "cosigned":
        return {
          line: await verifyCosignature(text, reply.body, cosigner),
          oldSize,
        };
      case "conflict":
        if (attempt === 1 && reply.size <= checkpoint.size) {
          oldSize = reply.size;
          break;
        }
        throw new LedgerError(
          "witness_rejected",
          `witness holds size ${String(reply.size)}, ledger is at ${String(checkpoint.size)}`,
        );
      case "rejected":
        throw new LedgerError(
          "witness_rejected",
          `add-checkpoint returned ${String(reply.status)}`,
        );
      default:
        return reply satisfies never;
    }
  }
}

async function savePendingCosign(
  deps: CosignDeps,
  size: number,
  lines: readonly string[],
  witnesses: readonly string[],
): Promise<void> {
  const { store } = deps;
  using repo = await deps.host.get(requireMeta(store, "repo_name"));
  const existing = await repo.readFile(
    recordedHead(store).commit,
    cosigPath(size),
  );
  const cosign: PendingCosign = {
    size,
    at: deps.now(),
    file: cosigFile(existing, lines),
    witnesses,
  };
  store.setMeta("pending_cosign", encodePendingCosign(cosign));
}

// signed-note text: everything up to and including the newline before the blank line
function noteText(note: string): string {
  return note.slice(0, note.lastIndexOf("\n\n") + 1);
}
