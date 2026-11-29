import { encodeCheckpoint, frontierRoot, signNote } from "@pq-ledger/crypto-ts";
import { checkpointOrigin } from "../core/entity.ts";
import { LedgerError } from "../core/errors.ts";
import { asGitOid } from "../core/git-objects.ts";
import { entriesFile } from "../core/repo-files.ts";
import {
  type PendingSeal,
  encodePendingSeal,
  parsePendingSeal,
} from "../core/seal-state.ts";
import type { SigningKeys } from "../core/signing-keys.ts";
import type { PushLog } from "./git-push.ts";
import type { LedgerStore, MetaKey } from "./ledger.ts";
import type { RepoHead, RepoHost } from "./repo.ts";
import { type SealPushDeps, pushSeal } from "./seal-push.ts";

export interface SealDeps extends SealPushDeps {
  readonly store: LedgerStore;
  readonly host: RepoHost;
  readonly loadKeys: () => Promise<SigningKeys>;
  readonly originPrefix: string;
}

export interface PreparedSeal {
  readonly repo: string;
  readonly head: RepoHead;
  readonly seal: PendingSeal;
}

// entries appended before init wait until a repo is recorded
export function sealableCount(store: LedgerStore): number {
  if (store.meta("head_sha") === null) return 0;
  return store.frontier().size - store.latestCheckpointSize();
}

// a saved pending seal is reused as is: re-signing would change the note and so the commit SHA
export async function prepareSeal(
  deps: SealDeps,
): Promise<PreparedSeal | null> {
  const { store } = deps;
  if (store.meta("head_sha") === null) return null;
  const repo = requireMeta(store, "repo_name");
  const head = {
    commit: asGitOid(requireMeta(store, "head_sha")),
    tree: asGitOid(requireMeta(store, "head_tree")),
  };
  const saved = store.meta("pending_seal");
  if (saved !== null) return { repo, head, seal: parsePendingSeal(saved) };

  const entityId = store.entityId();
  const frontier = store.frontier();
  const sealedSize = store.latestCheckpointSize();
  if (entityId === null || frontier.size === sealedSize) return null;
  const root = frontierRoot(frontier);
  const { signers } = await deps.loadKeys();
  const note = await signNote(
    encodeCheckpoint({
      origin: checkpointOrigin(deps.originPrefix, entityId),
      size: frontier.size,
      root,
      extensions: [],
    }),
    signers,
  );
  const seal: PendingSeal = {
    fromSeq: sealedSize,
    toSeq: frontier.size - 1,
    root,
    note,
    sealedAt: deps.now(),
  };
  store.setMeta("pending_seal", encodePendingSeal(seal));
  return { repo, head, seal };
}

export async function pushPreparedSeal(
  deps: SealDeps,
  prepared: PreparedSeal,
  log: PushLog,
): Promise<RepoHead> {
  const { store } = deps;
  const { seal } = prepared;
  const rows = store.entries(seal.fromSeq, seal.toSeq);
  if (rows.length !== seal.toSeq - seal.fromSeq + 1) {
    throw new LedgerError(
      "corrupt_state",
      `entries ${String(seal.fromSeq)}-${String(seal.toSeq)} are incomplete`,
    );
  }
  using repo = await deps.host.get(prepared.repo);
  const head = await pushSeal(
    repo,
    prepared.head,
    { ...seal, entries: entriesFile(rows) },
    deps,
    log,
  );
  store.transaction(() => {
    store.insertCheckpoint({
      size: seal.toSeq + 1,
      root: seal.root,
      note: seal.note,
      commitSha: head.commit,
      createdAt: seal.sealedAt,
    });
    store.setMeta("head_sha", head.commit);
    store.setMeta("head_tree", head.tree);
    store.deleteMeta("pending_seal");
  });
  return head;
}

function requireMeta(store: LedgerStore, key: MetaKey): string {
  const value = store.meta(key);
  if (value === null) {
    throw new LedgerError("corrupt_state", `meta ${key} missing after init`);
  }
  return value;
}
