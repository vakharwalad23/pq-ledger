import type { GitIdentity } from "../core/git-objects.ts";
import { type GitFile, buildCommit, loadBaseTrees } from "../core/git-tree.ts";
import {
  type SealContent,
  sealFiles,
  sealMessage,
} from "../core/repo-files.ts";
import { type PushDeps, type PushLog, pushCommit } from "./git-push.ts";
import type { LedgerRepo, RepoHead } from "./repo.ts";

export interface SealPushDeps extends PushDeps {
  readonly author: GitIdentity;
}

export interface FileCommit {
  readonly files: readonly GitFile[];
  // unix ms commit time
  readonly at: number;
  readonly message: string;
}

// retries must pass the same seal: fixed note and sealedAt rebuild the same commit SHA, so a landed push is recognized
export async function pushSeal(
  repo: LedgerRepo,
  head: RepoHead,
  seal: SealContent,
  deps: SealPushDeps,
  log: PushLog,
): Promise<RepoHead> {
  return pushFiles(
    repo,
    head,
    { files: sealFiles(seal), at: seal.sealedAt, message: sealMessage(seal) },
    deps,
    (level, event, fields) => {
      log(level, event, { to_seq: seal.toSeq, ...fields });
    },
  );
}

// one fast-forward commit of files on top of head; same inputs rebuild the same SHA
export async function pushFiles(
  repo: LedgerRepo,
  head: RepoHead,
  commit: FileCommit,
  deps: SealPushDeps,
  log: PushLog,
): Promise<RepoHead> {
  const base = await loadBaseTrees(
    repo.readTree,
    head.tree,
    commit.files.map(({ path }) => path),
  );
  const built = buildCommit({
    base,
    files: commit.files,
    parents: [head.commit],
    author: deps.author,
    at: commit.at,
    message: commit.message,
  });
  await pushCommit(repo, head.commit, built, deps, log);
  return { commit: built.commit, tree: built.tree };
}
