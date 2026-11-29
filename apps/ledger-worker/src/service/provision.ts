import {
  encodeCheckpoint,
  merkleRoot,
  parseCheckpoint,
  signNote,
  toBase64,
  verifyNote,
} from "@pq-ledger/crypto-ts";
import { checkEntityId, checkWitnessEmail, repoName } from "../core/entity.ts";
import { LedgerError } from "../core/errors.ts";
import {
  type GitIdentity,
  type GitObject,
  type GitOid,
  commitObject,
} from "../core/git-objects.ts";
import { applyFiles } from "../core/git-tree.ts";
import type { PushStatus, RefUpdate } from "../core/receive-pack.ts";
import {
  MAIN_REF,
  checkpointPath,
  initialRepoFiles,
} from "../core/repo-files.ts";
import type { SigningKeys } from "../core/signing-keys.ts";
import { type LedgerStore, checkEntity, pinEntity } from "./ledger.ts";

export interface GitHead {
  readonly commit: GitOid;
  readonly tree: GitOid;
  readonly parents: readonly GitOid[];
}

export interface LedgerRepo extends Disposable {
  head(): Promise<GitHead | null>;
  readFile(commit: GitOid, path: string): Promise<string | null>;
  push(update: RefUpdate, objects: readonly GitObject[]): Promise<PushStatus>;
}

export interface RepoHost {
  // creates the repo, or opens it if it already exists
  open(name: string, description: string): Promise<LedgerRepo>;
}

export interface ProvisionDeps {
  readonly store: LedgerStore;
  readonly host: RepoHost;
  // called only when a checkpoint must be signed or verified, so secrets are read per use
  readonly loadKeys: () => Promise<SigningKeys>;
  readonly originPrefix: string;
  readonly author: GitIdentity;
  readonly now: () => number;
}

export interface InitResult {
  readonly repo: string;
  readonly size: number;
  readonly head_sha: string;
}

interface ProvisionResult {
  readonly info: InitResult;
  readonly outcome: "created" | "recovered" | "existing";
}

interface InitialCommit {
  readonly commit: GitOid;
  readonly tree: GitOid;
  readonly note: string;
  readonly createdAt: number;
}

const EMPTY_ROOT = merkleRoot([]);
const MS_PER_S = 1000;

export async function provisionLedger(
  deps: ProvisionDeps,
  entityIdInput: string,
  witnessEmailInput: string,
): Promise<ProvisionResult> {
  const entityId = checkEntityId(entityIdInput);
  const witnessEmail = checkWitnessEmail(witnessEmailInput);
  const { store } = deps;
  const existing = store.transaction(() => {
    checkEntity(pinEntity(store, entityId), entityId);
    return reuseInit(store, witnessEmail);
  });
  if (existing !== null) return { info: existing, outcome: "existing" };

  const name = repoName(entityId);
  const origin = `${deps.originPrefix}${entityId}`;
  using repo = await deps.host.open(name, `PQ ledger for ${entityId}`);
  const head = await repo.head();
  const keys = await deps.loadKeys();
  const initial =
    head === null
      ? await pushInitialCommit(deps, repo, keys, entityId, origin)
      : await adoptInitialCommit(repo, keys, head, origin, deps.now());

  return store.transaction(() => {
    // a concurrent init may have recorded the repo while this one awaited
    const raced = reuseInit(store, witnessEmail);
    if (raced !== null) return { info: raced, outcome: "existing" };
    store.setMeta("repo_name", name);
    store.setMeta("head_sha", initial.commit);
    store.setMeta("head_tree", initial.tree);
    store.setMeta("witness_email", witnessEmail);
    store.insertCheckpoint({
      size: 0,
      root: EMPTY_ROOT,
      note: initial.note,
      commitSha: initial.commit,
      createdAt: initial.createdAt,
    });
    return {
      info: { repo: name, size: 0, head_sha: initial.commit },
      outcome: head === null ? "created" : "recovered",
    };
  });
}

// once the repo is recorded, init only updates the witness address
function reuseInit(
  store: LedgerStore,
  witnessEmail: string,
): InitResult | null {
  const repo = store.meta("repo_name");
  const headSha = store.meta("head_sha");
  if (repo === null || headSha === null) return null;
  store.setMeta("witness_email", witnessEmail);
  return { repo, size: store.latestCheckpointSize(), head_sha: headSha };
}

async function pushInitialCommit(
  deps: ProvisionDeps,
  repo: LedgerRepo,
  keys: SigningKeys,
  entityId: string,
  origin: string,
): Promise<InitialCommit> {
  const note = await signNote(
    encodeCheckpoint({ origin, size: 0, root: EMPTY_ROOT, extensions: [] }),
    keys.signers,
  );
  const files = initialRepoFiles({
    entityId,
    origin,
    manifest: keys.manifest,
    checkpoint: note,
  });
  const { root: tree, objects } = applyFiles(new Map(), files);
  const createdAt = deps.now();
  const commit = commitObject({
    tree,
    parents: [],
    author: deps.author,
    timestamp: Math.floor(createdAt / MS_PER_S),
    message: `init ${entityId} size=0 root=${toBase64(EMPTY_ROOT)}`,
  });
  const status = await repo.push(
    { ref: MAIN_REF, oldOid: null, newOid: commit.oid },
    [...objects, commit],
  );
  if (!status.ok) {
    throw new LedgerError(
      "git_push_rejected",
      `initial push rejected: ${status.reason}`,
    );
  }
  return { commit: commit.oid, tree, note, createdAt };
}

// a crash between push and meta write leaves our signed root commit as HEAD; adopt only that
async function adoptInitialCommit(
  repo: LedgerRepo,
  keys: SigningKeys,
  head: GitHead,
  origin: string,
  createdAt: number,
): Promise<InitialCommit> {
  if (head.parents.length > 0) {
    throw new LedgerError(
      "corrupt_state",
      "repo has commits this ledger never recorded",
    );
  }
  const note = await repo.readFile(head.commit, checkpointPath(0));
  if (note === null) {
    throw new LedgerError("corrupt_state", "repo HEAD has no checkpoint 0");
  }
  const { text, verified } = await verifyNote(note, keys.verifiers);
  const checkpoint = parseCheckpoint(text);
  if (
    verified.length !== keys.verifiers.length ||
    checkpoint.origin !== origin ||
    checkpoint.size !== 0 ||
    toBase64(checkpoint.root) !== toBase64(EMPTY_ROOT)
  ) {
    throw new LedgerError(
      "corrupt_state",
      "repo checkpoint 0 is not this ledger's signed empty checkpoint",
    );
  }
  return { commit: head.commit, tree: head.tree, note, createdAt };
}
