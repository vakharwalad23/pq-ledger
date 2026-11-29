import assert from "node:assert/strict";
import { test } from "node:test";
import { type GitOid, asGitOid } from "../core/git-objects.ts";
import type { BuiltCommit } from "../core/git-tree.ts";
import { hasCode } from "../core/test-support.ts";
import { type PushLog, pushCommit } from "./git-push.ts";
import type { LedgerRepo } from "./repo.ts";

type Step = "ok" | "ng" | "throw" | "land_then_throw";

const EXPECTED = asGitOid("a".repeat(40));
const FOREIGN = asGitOid("f".repeat(40));
const BUILT: BuiltCommit = {
  commit: asGitOid("c".repeat(40)),
  tree: asGitOid("d".repeat(40)),
  objects: [],
};

interface Harness {
  readonly repo: LedgerRepo;
  readonly pushes: Step[];
  readonly logs: [string, Readonly<Record<string, unknown>>][];
  readonly sleeps: number[];
  readonly run: () => Promise<void>;
}

// expected head defaults to the starting head; pass another to simulate a moved remote
function harness(
  start: GitOid | null,
  steps: Step[],
  expected: GitOid | null = start,
): Harness {
  let head = start;
  const pushes: Step[] = [];
  const logs: Harness["logs"] = [];
  const sleeps: number[] = [];
  const repo: LedgerRepo = {
    head: () =>
      Promise.resolve(head && { commit: head, tree: head, parents: [] }),
    readTree: () => Promise.resolve(null),
    readFile: () => Promise.resolve(null),
    push: (update) => {
      const step = steps.shift() ?? "ok";
      pushes.push(step);
      if (step === "ok" || step === "land_then_throw") head = update.newOid;
      if (step === "ng") return Promise.resolve({ ok: false, reason: "stale" });
      if (step === "ok") return Promise.resolve({ ok: true });
      return Promise.reject(new Error("socket closed"));
    },
    [Symbol.dispose]: () => undefined,
  };
  const log: PushLog = (_level, event, fields) => logs.push([event, fields]);
  const deps = {
    now: () => 0,
    sleep: (ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
  return {
    repo,
    pushes,
    logs,
    sleeps,
    run: () => pushCommit(repo, expected, BUILT, deps, log),
  };
}

function events(h: Harness): string[] {
  return h.logs.map(([event, fields]) => `${event}:${String(fields.attempt)}`);
}

test("pushes once when the head is the expected one", async () => {
  for (const start of [EXPECTED, null]) {
    const h = harness(start, ["ok"]);
    await h.run();
    assert.deepEqual(h.pushes, ["ok"]);
    assert.deepEqual(events(h), ["push_ok:1"]);
  }
});

test("retries a failed push with backoff and logs each failure", async () => {
  const h = harness(EXPECTED, ["throw", "ok"]);
  await h.run();
  assert.deepEqual(events(h), ["push_fail:1", "push_ok:2"]);
  assert.equal(h.logs[0]?.[1].error, "socket closed");
  assert.deepEqual(h.sleeps, [250]);
});

test("a push that landed but lost its reply is not pushed again", async () => {
  const h = harness(EXPECTED, ["land_then_throw"]);
  await h.run();
  assert.deepEqual(h.pushes, ["land_then_throw"]);
  assert.deepEqual(events(h), ["push_fail:1", "push_ok:2"]);
});

test("a head that already equals the commit skips the push", async () => {
  const h = harness(BUILT.commit, [], EXPECTED);
  await h.run();
  assert.deepEqual(h.pushes, []);
  assert.deepEqual(events(h), ["push_ok:1"]);
});

test("a foreign head is rejected at once, never pushed or retried", async () => {
  const h = harness(FOREIGN, [], EXPECTED);
  await assert.rejects(h.run(), hasCode("git_push_rejected"));
  assert.deepEqual(h.pushes, []);
  assert.deepEqual(h.logs, []);
});

test("gives up after three rejected attempts", async () => {
  const h = harness(EXPECTED, ["ng", "ng", "ng"]);
  await assert.rejects(h.run(), hasCode("git_push_rejected"));
  assert.deepEqual(events(h), ["push_fail:1", "push_fail:2", "push_fail:3"]);
  assert.deepEqual(h.sleeps, [250, 500]);
});
