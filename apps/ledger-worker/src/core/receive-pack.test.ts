import assert from "node:assert/strict";
import { test } from "node:test";
import { LedgerError } from "./errors.ts";
import { type GitOid, asGitOid } from "./git-objects.ts";
import {
  type GitFile,
  type TreeReader,
  buildCommit,
  loadBaseTrees,
} from "./git-tree.ts";
import { parseReportStatus, receivePackRequest } from "./receive-pack.ts";
import { type TempRepo, tempBareRepo } from "./test-support.ts";

const REF = "refs/heads/main";
const BOT = { name: "ledger-bot", email: "ledger@example.com" };
const encoder = new TextEncoder();

interface Head {
  readonly commit: GitOid;
  readonly tree: GitOid;
}

function treeReader(repo: TempRepo): TreeReader {
  return (oid) => {
    const entries = repo
      .git(["ls-tree", oid])
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [meta = "", name = ""] = line.split("\t");
        const [mode = "", , hash = ""] = meta.split(" ");
        return { mode: mode.replace(/^0/, ""), name, oid: asGitOid(hash) };
      });
    return Promise.resolve(entries);
  };
}

function files(entries: Record<string, string>): GitFile[] {
  return Object.entries(entries).map(([path, text]) => ({
    path,
    content: encoder.encode(text),
  }));
}

async function seal(repo: TempRepo, head: Head | null, written: GitFile[]) {
  const paths = written.map(({ path }) => path);
  const base = head
    ? await loadBaseTrees(treeReader(repo), head.tree, paths)
    : new Map();
  const built = buildCommit({
    base,
    files: written,
    parents: head ? [head.commit] : [],
    author: BOT,
    at: 1_764_000_000_999,
    message: `seal ${paths.join(",")}`,
  });
  const request = receivePackRequest(
    { ref: REF, oldOid: head?.commit ?? null, newOid: built.commit },
    built.objects,
  );
  const report = repo.git(["receive-pack", "--stateless-rpc", "."], request);
  return {
    head: { commit: built.commit, tree: built.tree },
    sent: built.objects.length,
    status: parseReportStatus(encoder.encode(report), REF),
  };
}

test("pushes seals that build on the previous head without a fetch", async () => {
  using repo = tempBareRepo();
  const first = await seal(
    repo,
    null,
    files({
      "entries/2026/11/28/0-2.jsonl": "a\nb\nc\n",
      "checkpoints/3": "cp3\n",
      "checkpoints/latest": "cp3\n",
    }),
  );
  assert.deepEqual(first.status, { ok: true });

  const second = await seal(
    repo,
    first.head,
    files({
      "entries/2026/11/29/3-4.jsonl": "d\ne\n",
      "checkpoints/5": "cp5\n",
      "checkpoints/latest": "cp5\n",
    }),
  );
  assert.deepEqual(second.status, { ok: true });
  // 2 blobs (latest dedups with checkpoints/5) + 6 trees on the written paths + 1 commit
  assert.equal(second.sent, 9);

  repo.git(["fsck", "--full", "--strict"]);
  assert.equal(repo.git(["rev-parse", "main"]).trim(), second.head.commit);
  // commit time is the spec's unix ms floored to seconds
  assert.equal(
    repo.git(["log", "-1", "--format=%ct", "main"]).trim(),
    "1764000000",
  );
  assert.deepEqual(
    repo
      .git(["ls-tree", "-r", "--name-only", "main"])
      .split("\n")
      .filter(Boolean),
    [
      "checkpoints/3",
      "checkpoints/5",
      "checkpoints/latest",
      "entries/2026/11/28/0-2.jsonl",
      "entries/2026/11/29/3-4.jsonl",
    ],
  );
  assert.equal(repo.git(["show", "main:checkpoints/latest"]), "cp5\n");

  const stale = await seal(repo, first.head, files({ "checkpoints/9": "x\n" }));
  assert.equal(stale.status.ok, false);
  assert.equal(repo.git(["rev-parse", "main"]).trim(), second.head.commit);
});

test("loadBaseTrees fails when a listed tree is missing", async () => {
  const missing = asGitOid("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
  const reader: TreeReader = () => Promise.resolve(null);
  await assert.rejects(
    loadBaseTrees(reader, missing, ["a/b"]),
    (err: unknown) =>
      err instanceof LedgerError && err.code === "missing_git_tree",
  );
});

test("parseReportStatus maps ERR and rejects malformed reports", () => {
  assert.deepEqual(
    parseReportStatus(encoder.encode("0016ERR access denied\n0000"), REF),
    {
      ok: false,
      reason: "access denied",
    },
  );
  for (const body of ["", "zzzz", "000eunpack ok\n0000", "00ffunpack ok\n"]) {
    assert.throws(
      () => parseReportStatus(encoder.encode(body), REF),
      (err: unknown) =>
        err instanceof LedgerError && err.code === "invalid_git_report",
    );
  }
});
