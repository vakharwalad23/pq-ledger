import {
  type Hash32,
  encodeCheckpoint,
  leafHash,
  merkleRoot,
  signNote,
  toBase64,
} from "@pq-ledger/crypto-ts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { artifactsRepoHost } from "../src/adapters/artifacts-repo.ts";
import { asGitOid, commitObject } from "../src/core/git-objects.ts";
import { MAIN_REF, type SealContent } from "../src/core/repo-files.ts";
import type { PushLog } from "../src/service/git-push.ts";
import type { LedgerRepo, RepoHead } from "../src/service/repo.ts";
import { pushSeal } from "../src/service/seal-push.ts";
import {
  AUTHOR,
  ORIGIN_PREFIX,
  expectRejection,
  loadKeys,
  newEntity,
  provisionIn,
  readText,
} from "./support.ts";

const encoder = new TextEncoder();
const DAY_MS = 86_400_000;
const SEALED_AT = Date.UTC(2026, 10, 29, 23, 59, 59);
const leaves: Hash32[] = Array.from({ length: 8 }, (_, i) =>
  leafHash(encoder.encode(`entry-${String(i)}`)),
);

interface Ledger {
  readonly entityId: string;
  readonly repoName: string;
  readonly head: RepoHead;
}

async function provisioned(): Promise<Ledger> {
  const { entityId, stub } = newEntity();
  const { info } = await provisionIn(stub, entityId);
  using repo = await env.ARTIFACTS.get(info.repo);
  const [initial] = await repo.log({ ref: "main", limit: 1 });
  if (initial === undefined) throw new Error("init left no commit");
  return {
    entityId,
    repoName: info.repo,
    head: {
      commit: asGitOid(initial.hash),
      tree: asGitOid(initial.treeHash),
    },
  };
}

async function sealOf(
  entityId: string,
  fromSeq: number,
  toSeq: number,
  sealedAt: number,
): Promise<SealContent> {
  const size = toSeq + 1;
  const root = merkleRoot(leaves.slice(0, size));
  const { signers } = await loadKeys();
  const note = await signNote(
    encodeCheckpoint({
      origin: `${ORIGIN_PREFIX}${entityId}`,
      size,
      root,
      extensions: [],
    }),
    signers,
  );
  const lines = leaves
    .slice(fromSeq, size)
    .map((leaf) => `${toBase64(leaf)}\n`)
    .join("");
  return {
    fromSeq,
    toSeq,
    root,
    note,
    entries: encoder.encode(lines),
    sealedAt,
  };
}

function recorder(): { log: PushLog; events: string[] } {
  const events: string[] = [];
  return {
    events,
    log: (_level, event, fields) => {
      events.push(`${event}:${String(fields.to_seq)}`);
    },
  };
}

function seal(
  repo: LedgerRepo,
  head: RepoHead,
  content: SealContent,
  log: PushLog = () => undefined,
): Promise<RepoHead> {
  return pushSeal(
    repo,
    head,
    content,
    { author: AUTHOR, now: Date.now, sleep: () => Promise.resolve() },
    log,
  );
}

describe("pushSeal", () => {
  it("chains seals on the recorded head and keeps earlier files", async () => {
    const ledger = await provisioned();
    using repo = await artifactsRepoHost(env.ARTIFACTS).open(
      ledger.repoName,
      "",
    );
    const first = await sealOf(ledger.entityId, 0, 2, SEALED_AT);
    const second = await sealOf(ledger.entityId, 3, 4, SEALED_AT + DAY_MS);
    const { log, events } = recorder();
    const head1 = await seal(repo, ledger.head, first, log);
    const head2 = await seal(repo, head1, second, log);
    expect(events).toEqual(["push_ok:2", "push_ok:4"]);

    using raw = await env.ARTIFACTS.get(ledger.repoName);
    const history = await raw.log({ ref: "main" });
    expect(history.map(({ hash }) => hash)).toEqual([
      head2.commit,
      head1.commit,
      ledger.head.commit,
    ]);
    expect(history[0]).toMatchObject({
      treeHash: head2.tree,
      parents: [head1.commit],
      message: `seal 3-4 size=5 root=${toBase64(second.root)}`,
      author: AUTHOR,
      committer: AUTHOR,
      committedAt: Math.floor((SEALED_AT + DAY_MS) / 1000),
    });

    expect(await readText(raw, "checkpoints/latest")).toBe(second.note);
    expect(await readText(raw, "checkpoints/5")).toBe(second.note);
    expect(await readText(raw, "checkpoints/3")).toBe(first.note);
    expect(await readText(raw, "entries/2026/11/29/0-2.jsonl")).toBe(
      new TextDecoder().decode(first.entries),
    );
    expect(await readText(raw, "entries/2026/11/30/3-4.jsonl")).toBe(
      new TextDecoder().decode(second.entries),
    );
    for (const kept of ["checkpoints/0", "keys/keys.json", "README.md"]) {
      expect(await readText(raw, kept)).not.toBe("");
    }
  });

  it("re-sending the same seal returns the landed commit without a new one", async () => {
    const ledger = await provisioned();
    using repo = await artifactsRepoHost(env.ARTIFACTS).open(
      ledger.repoName,
      "",
    );
    const content = await sealOf(ledger.entityId, 0, 2, SEALED_AT);
    const landed = await seal(repo, ledger.head, content);
    expect(await seal(repo, ledger.head, content)).toEqual(landed);
    using raw = await env.ARTIFACTS.get(ledger.repoName);
    expect(await raw.log({ ref: "main" })).toHaveLength(2);
  });

  it("refuses to push over a head someone else moved", async () => {
    const ledger = await provisioned();
    using repo = await artifactsRepoHost(env.ARTIFACTS).open(
      ledger.repoName,
      "",
    );
    const foreign = commitObject({
      tree: ledger.head.tree,
      parents: [ledger.head.commit],
      author: AUTHOR,
      timestamp: Math.floor(SEALED_AT / 1000),
      message: "foreign",
    });
    expect(
      await repo.push(
        { ref: MAIN_REF, oldOid: ledger.head.commit, newOid: foreign.oid },
        [foreign],
      ),
    ).toEqual({ ok: true });
    const content = await sealOf(ledger.entityId, 0, 2, SEALED_AT);
    await expectRejection(
      seal(repo, ledger.head, content),
      "git_push_rejected",
    );
    expect((await repo.head())?.commit).toBe(foreign.oid);
  });
});
