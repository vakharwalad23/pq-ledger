import {
  encodeCheckpoint,
  merkleRoot,
  parseCheckpoint,
  signNote,
  toBase64,
  verifyNote,
} from "@pq-ledger/crypto-ts";
import {
  checkEntityId,
  checkWitnessEmail,
  checkpointOrigin,
  repoName,
} from "../core/entity.ts";
import { LedgerError } from "../core/errors.ts";
import type { GitIdentity, GitOid } from "../core/git-objects.ts";
import { buildCommit } from "../core/git-tree.ts";
import { checkpointPath, initialRepoFiles } from "../core/repo-files.ts";
import type { SigningKeys } from "../core/signing-keys.ts";
import {
  type WitnessSchedule,
  nextWitnessAt,
} from "../core/witness-schedule.ts";
import { type PushDeps, type PushLog, pushCommit } from "./git-push.ts";
import { type LedgerStore, checkEntity, pinEntity } from "./ledger.ts";
import type { GitHead, LedgerRepo, RepoHost } from "./repo.ts";
import { recordWitnessEmail } from "./witness.ts";

export interface ProvisionDeps extends PushDeps {
  readonly store: LedgerStore;
  readonly host: RepoHost;
  // called only when a checkpoint must be signed or verified, so secrets are read per use
  readonly loadKeys: () => Promise<SigningKeys>;
  readonly originPrefix: string;
  readonly author: GitIdentity;
  readonly witnessSchedule: WitnessSchedule;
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

export async function provisionLedger(
  deps: ProvisionDeps,
  entityIdInput: string,
  witnessEmailInput: string,
  log: PushLog,
): Promise<ProvisionResult> {
  const entityId = checkEntityId(entityIdInput);
  const witness = {
    email: checkWitnessEmail(witnessEmailInput),
    firstRunAt: nextWitnessAt(deps.now(), deps.witnessSchedule),
  };
  const { store } = deps;
  const existing = store.transaction(() => {
    checkEntity(pinEntity(store, entityId), entityId);
    return reuseInit(store, witness);
  });
  if (existing !== null) return { info: existing, outcome: "existing" };

  const name = repoName(entityId);
  const origin = checkpointOrigin(deps.originPrefix, entityId);
  using repo = await deps.host.open(name, `PQ ledger for ${entityId}`);
  const head = await repo.head();
  const keys = await deps.loadKeys();
  const initial =
    head === null
      ? await pushInitialCommit(deps, repo, keys, { entityId, origin }, log)
      : await adoptInitialCommit(repo, keys, head, origin, deps.now());

  return store.transaction(() => {
    // a concurrent init may have recorded the repo while this one awaited
    const raced = reuseInit(store, witness);
    if (raced !== null) return { info: raced, outcome: "existing" };
    store.setMeta("repo_name", name);
    store.setMeta("head_sha", initial.commit);
    store.setMeta("head_tree", initial.tree);
    recordWitnessEmail(store, witness.email, witness.firstRunAt);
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
  witness: { readonly email: string; readonly firstRunAt: number },
): InitResult | null {
  const repo = store.meta("repo_name");
  const headSha = store.meta("head_sha");
  if (repo === null || headSha === null) return null;
  recordWitnessEmail(store, witness.email, witness.firstRunAt);
  return { repo, size: store.latestCheckpointSize(), head_sha: headSha };
}

async function pushInitialCommit(
  deps: ProvisionDeps,
  repo: LedgerRepo,
  keys: SigningKeys,
  { entityId, origin }: { readonly entityId: string; readonly origin: string },
  log: PushLog,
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
  const createdAt = deps.now();
  const built = buildCommit({
    base: new Map(),
    files,
    parents: [],
    author: deps.author,
    at: createdAt,
    message: `init ${entityId} size=0 root=${toBase64(EMPTY_ROOT)}`,
  });
  await pushCommit(repo, null, built, deps, log);
  return { commit: built.commit, tree: built.tree, note, createdAt };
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
