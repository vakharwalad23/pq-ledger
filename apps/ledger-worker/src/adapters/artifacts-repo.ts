import { asGitOid } from "../core/git-objects.ts";
import { receivePackRequest } from "../core/receive-pack.ts";
import { MAIN_BRANCH } from "../core/repo-files.ts";
import type { LedgerRepo, RepoHost } from "../service/repo.ts";
import { artifactsTreeReader, pushReceivePack } from "./artifacts-git.ts";

const WRITE_TOKEN_TTL_S = 300;

export function artifactsRepoHost(artifacts: Artifacts): RepoHost {
  return {
    open: async (name, description) =>
      openRepo(
        artifacts,
        name,
        await createIfMissing(artifacts, name, description),
      ),
    get: (name) => openRepo(artifacts, name, null),
  };
}

async function openRepo(
  artifacts: Artifacts,
  name: string,
  creationToken: string | null,
): Promise<LedgerRepo> {
  const repo = await artifacts.get(name);
  try {
    // the creation token's TTL is not ours to pick; every push mints a short-lived one
    if (creationToken !== null) await repo.revokeToken(creationToken);
    const { remote } = await repo.info();
    return ledgerRepo(repo, remote);
  } catch (err) {
    repo[Symbol.dispose]();
    throw err;
  }
}

async function createIfMissing(
  artifacts: Artifacts,
  name: string,
  description: string,
): Promise<string | null> {
  try {
    const created = await artifacts.create(name, {
      description,
      setDefaultBranch: MAIN_BRANCH,
    });
    return created.token;
  } catch (err) {
    if (isArtifactsError(err, "ALREADY_EXISTS")) return null;
    throw err;
  }
}

function ledgerRepo(repo: ArtifactsRepo, remote: string): LedgerRepo {
  return {
    head: async () => {
      const [commit] = await repo.log({ ref: MAIN_BRANCH, limit: 1 });
      if (commit === undefined) return null;
      return {
        commit: asGitOid(commit.hash),
        tree: asGitOid(commit.treeHash),
        parents: commit.parents.map(asGitOid),
      };
    },
    readTree: artifactsTreeReader(repo),
    readFile: async (commit, path) => {
      const blob = await repo.readFile({ ref: commit, path });
      return blob === null ? null : blob.text();
    },
    push: async (update, objects) => {
      const token = await repo.createToken("write", WRITE_TOKEN_TTL_S);
      return pushReceivePack({
        remote,
        token: token.plaintext,
        ref: update.ref,
        body: receivePackRequest(update, objects),
      });
    },
    [Symbol.dispose]: () => {
      repo[Symbol.dispose]();
    },
  };
}

function isArtifactsError(err: unknown, code: ArtifactsErrorCode): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}
