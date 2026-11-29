import { LedgerError } from "../core/errors.ts";
import { asGitOid } from "../core/git-objects.ts";
import type { TreeReader } from "../core/git-tree.ts";
import { type PushStatus, parseReportStatus } from "../core/receive-pack.ts";

export interface ReceivePackPush {
  readonly remote: string;
  readonly token: string;
  readonly ref: string;
  readonly body: Uint8Array;
}

export function artifactsTreeReader(repo: ArtifactsRepo): TreeReader {
  return async (oid) => {
    const entries = await repo.readTree(oid);
    return (
      entries?.map(({ mode, name, hash }) => ({
        mode,
        name,
        oid: asGitOid(hash),
      })) ?? null
    );
  };
}

export async function pushReceivePack(
  push: ReceivePackPush,
): Promise<PushStatus> {
  const response = await fetch(`${push.remote}/git-receive-pack`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${push.token}`,
      "Content-Type": "application/x-git-receive-pack-request",
      Accept: "application/x-git-receive-pack-result",
    },
    body: push.body,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new LedgerError(
      "git_push_http",
      `receive-pack returned ${String(response.status)}`,
    );
  }
  return parseReportStatus(
    new Uint8Array(await response.arrayBuffer()),
    push.ref,
  );
}
