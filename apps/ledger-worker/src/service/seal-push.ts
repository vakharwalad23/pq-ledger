import type { GitIdentity } from "../core/git-objects.ts";
import { buildCommit, loadBaseTrees } from "../core/git-tree.ts";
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

// retries must pass the same seal: fixed note and sealedAt rebuild the same commit SHA, so a landed push is recognized
export async function pushSeal(
  repo: LedgerRepo,
  head: RepoHead,
  seal: SealContent,
  deps: SealPushDeps,
  log: PushLog,
): Promise<RepoHead> {
  const files = sealFiles(seal);
  const base = await loadBaseTrees(
    repo.readTree,
    head.tree,
    files.map(({ path }) => path),
  );
  const built = buildCommit({
    base,
    files,
    parents: [head.commit],
    author: deps.author,
    at: seal.sealedAt,
    message: sealMessage(seal),
  });
  await pushCommit(repo, head.commit, built, deps, (level, event, fields) => {
    log(level, event, { to_seq: seal.toSeq, ...fields });
  });
  return { commit: built.commit, tree: built.tree };
}
