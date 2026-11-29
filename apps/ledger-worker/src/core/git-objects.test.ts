import assert from "node:assert/strict";
import { test } from "node:test";
import { LedgerError } from "./errors.ts";
import {
  FILE_MODE,
  TREE_MODE,
  asGitOid,
  blobObject,
  commitObject,
  treeObject,
} from "./git-objects.ts";
import { tempBareRepo } from "./test-support.ts";

const isLedgerError = (err: unknown): boolean => err instanceof LedgerError;
const encoder = new TextEncoder();

test("blob and empty tree match well-known git oids", () => {
  assert.equal(
    blobObject(encoder.encode("hello\n")).oid,
    "ce013625030ba8dba906f756967f9e9ca394464a",
  );
  assert.equal(treeObject([]).oid, "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
});

test("tree sorts subtrees as if suffixed by slash, like git mktree", () => {
  using repo = tempBareRepo();
  const blob = blobObject(encoder.encode("x")).oid;
  const empty = treeObject([]).oid;
  const tree = treeObject([
    { mode: FILE_MODE, name: "a.b", oid: blob },
    { mode: TREE_MODE, name: "a", oid: empty },
    { mode: FILE_MODE, name: "a-c", oid: blob },
  ]);
  const listing = `100644 blob ${blob}\ta.b\n040000 tree ${empty}\ta\n100644 blob ${blob}\ta-c\n`;
  assert.equal(tree.oid, repo.git(["mktree", "--missing"], listing).trim());
});

test("commit is deterministic and passes git object checks", () => {
  using repo = tempBareRepo();
  const input = {
    tree: treeObject([]).oid,
    parents: [asGitOid("ce013625030ba8dba906f756967f9e9ca394464a")],
    author: { name: "ledger-bot", email: "ledger@example.com" },
    timestamp: 1_764_000_000,
    message: "seal 0-2 size=3 root=abc=",
  };
  const commit = commitObject(input);
  assert.equal(commit.oid, commitObject(input).oid);
  const hashed = repo.git(
    ["hash-object", "-t", "commit", "--stdin"],
    commit.body,
  );
  assert.equal(commit.oid, hashed.trim());
});

test("rejects bad oids, names and identities", () => {
  assert.throws(
    () => asGitOid("CE013625030BA8DBA906F756967F9E9CA394464A"),
    isLedgerError,
  );
  const oid = treeObject([]).oid;
  for (const name of ["", ".", "..", "a/b", "a\0b"]) {
    assert.throws(
      () => treeObject([{ mode: FILE_MODE, name, oid }]),
      isLedgerError,
    );
  }
  assert.throws(
    () =>
      commitObject({
        tree: oid,
        parents: [],
        author: { name: "x>", email: "y" },
        timestamp: 0,
        message: "m",
      }),
    isLedgerError,
  );
});
