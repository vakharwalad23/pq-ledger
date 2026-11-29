import {
  type Hash32,
  type Receipt,
  asHash32,
  fromBase64,
  merkleRoot,
  parseCheckpoint,
  toBase64,
  verifyConsistency,
  verifyNote,
} from "@pq-ledger/crypto-ts";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { artifactsRepoHost } from "../src/adapters/artifacts-repo.ts";
import { sqlLedgerStore } from "../src/adapters/sql-store.ts";
import type { LedgerEvent } from "../src/core/event.ts";
import { asGitOid, commitObject } from "../src/core/git-objects.ts";
import { MAIN_REF } from "../src/core/repo-files.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import type { RepoHost } from "../src/service/repo.ts";
import {
  type SealDeps,
  prepareSeal,
  pushPreparedSeal,
} from "../src/service/seal.ts";
import { witnessDueAt } from "../src/service/witness.ts";
import {
  AUTHOR,
  REQUEST_ID,
  type Stub,
  WITNESS,
  expectRejection,
  loadKeys,
  newEntity,
  noLog,
  readText,
  seedKeys,
} from "./support.ts";

const RETRY_FLOOR_MS = 50_000;

function makeEvents(entityId: string, from: number, to: number): LedgerEvent[] {
  return Array.from({ length: to - from }, (_, i) => ({
    event_id: `ev-${String(from + i)}`,
    entity_id: entityId,
    type: "record_created",
    data: { n: from + i },
  }));
}

function leavesOf(receipts: readonly Receipt[]): Hash32[] {
  return receipts.map(({ leaf_hash }) => asHash32(fromBase64(leaf_hash)));
}

function witnessDueOf(stub: Stub): Promise<number | null> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    witnessDueAt(sqlLedgerStore(state.storage)),
  );
}

function alarmOf(stub: Stub): Promise<number | null> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    state.storage.getAlarm(),
  );
}

function pendingSealOf(stub: Stub): Promise<string | null> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    sqlLedgerStore(state.storage).meta("pending_seal"),
  );
}

function sealedAtOf(stub: Stub, size: number): Promise<number | undefined> {
  return runInDurableObject(
    stub,
    (_: LedgerDO, state) =>
      sqlLedgerStore(state.storage).checkpoint(size)?.createdAt,
  );
}

async function initialized(): Promise<{ entityId: string; stub: Stub }> {
  const ledger = newEntity();
  await ledger.stub.init(ledger.entityId, WITNESS, REQUEST_ID);
  return ledger;
}

async function verifiedCheckpoint(note: string) {
  const { verifiers } = await loadKeys();
  const { text, verified } = await verifyNote(note, verifiers);
  expect(verified).toHaveLength(2);
  return parseCheckpoint(text);
}

function utcDayDir(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replaceAll("-", "/");
}

describe("seal alarm", () => {
  beforeAll(seedKeys);

  it("waits for init before scheduling, then init schedules it", async () => {
    const { entityId, stub } = newEntity();
    await stub.appendBatch(makeEvents(entityId, 0, 1), REQUEST_ID);
    expect(await alarmOf(stub)).toBeNull();
    await stub.init(entityId, WITNESS, REQUEST_ID);
    expect(await alarmOf(stub)).not.toBeNull();
  });

  it("seals pending entries into a signed checkpoint and a commit", async () => {
    const { entityId, stub } = await initialized();
    const before = Date.now();
    const events = makeEvents(entityId, 0, 3);
    const receipts = await stub.appendBatch(events, REQUEST_ID);
    const alarm = await alarmOf(stub);
    expect(alarm).toBeGreaterThanOrEqual(before + Number(env.SEAL_INTERVAL_MS));

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const status = await stub.status(REQUEST_ID);
    expect(status).toMatchObject({ size: 3, sealed_size: 3, pending: 0 });
    // nothing left to seal: the alarm waits for the next witness run
    expect(await alarmOf(stub)).toBe(await witnessDueOf(stub));

    const note = await stub.getCheckpoint(null, REQUEST_ID);
    expect(await stub.getCheckpoint(3, REQUEST_ID)).toBe(note);
    const checkpoint = await verifiedCheckpoint(note);
    expect(checkpoint).toMatchObject({
      origin: `${env.ORIGIN_PREFIX}${entityId}`,
      size: 3,
    });
    expect(toBase64(checkpoint.root)).toBe(
      toBase64(merkleRoot(leavesOf(receipts))),
    );

    using repo = await env.ARTIFACTS.get(`entity-${entityId}`);
    const [head] = await repo.log({ ref: "main", limit: 1 });
    expect(head).toMatchObject({
      hash: status.head_sha,
      message: `seal 0-2 size=3 root=${toBase64(checkpoint.root)}`,
    });
    expect(await readText(repo, "checkpoints/latest")).toBe(note);
    const sealedAt = await sealedAtOf(stub, 3);
    const lines = (
      await readText(repo, `entries/${utcDayDir(sealedAt ?? 0)}/0-2.jsonl`)
    )
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual(
      receipts.map((receipt, i) => ({
        seq: receipt.seq,
        leaf_hash: receipt.leaf_hash,
        received_at: receipt.received_at,
        event: events[i],
      })),
    );
    await expectRejection(stub.getCheckpoint(7, REQUEST_ID), "not_found");
  });

  it("seals later entries on top with a consistent tree", async () => {
    const { entityId, stub } = await initialized();
    await stub.appendBatch(makeEvents(entityId, 0, 3), REQUEST_ID);
    await runDurableObjectAlarm(stub);
    await stub.appendBatch(makeEvents(entityId, 3, 5), REQUEST_ID);
    expect(await alarmOf(stub)).not.toBeNull();
    await runDurableObjectAlarm(stub);

    expect(await stub.status(REQUEST_ID)).toMatchObject({
      sealed_size: 5,
      pending: 0,
    });
    const old = await verifiedCheckpoint(
      await stub.getCheckpoint(3, REQUEST_ID),
    );
    const next = await verifiedCheckpoint(
      await stub.getCheckpoint(null, REQUEST_ID),
    );
    const { proof } = await stub.getConsistencyProof(3, 5, REQUEST_ID);
    expect(
      verifyConsistency(
        3,
        5,
        proof.map((hash) => asHash32(fromBase64(hash))),
        old.root,
        next.root,
      ),
    ).toBe(true);
    using repo = await env.ARTIFACTS.get(`entity-${entityId}`);
    const [head] = await repo.log({ ref: "main", limit: 1 });
    expect(head?.message).toMatch(/^seal 3-4 size=5 /);
  });

  it("a full batch seals at once, without waiting an interval", async () => {
    const { entityId, stub } = await initialized();
    const batch = Number(env.MAX_BATCH);
    await stub.appendBatch(makeEvents(entityId, 0, batch), REQUEST_ID);
    // the alarm is due now, so the runtime fires it on its own
    await vi.waitFor(
      async () => {
        expect(await stub.status(REQUEST_ID)).toMatchObject({
          sealed_size: batch,
        });
      },
      { timeout: Number(env.SEAL_INTERVAL_MS) - 1000 },
    );
  });

  it("a failed seal is logged, kept pending and retried later", async () => {
    const { entityId, stub } = await initialized();
    await stub.appendBatch(makeEvents(entityId, 0, 2), REQUEST_ID);
    const { head_sha: headSha } = await stub.status(REQUEST_ID);
    using repo = await artifactsRepoHost(env.ARTIFACTS).get(
      `entity-${entityId}`,
    );
    const head = await repo.head();
    if (head === null || headSha === null) throw new Error("missing head");
    const foreign = commitObject({
      tree: head.tree,
      parents: [asGitOid(headSha)],
      author: AUTHOR,
      timestamp: Math.floor(Date.now() / 1000),
      message: "foreign",
    });
    await repo.push(
      { ref: MAIN_REF, oldOid: head.commit, newOid: foreign.oid },
      [foreign],
    );

    const before = Date.now();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await alarmOf(stub)).toBeGreaterThanOrEqual(before + RETRY_FLOOR_MS);
    expect(await pendingSealOf(stub)).not.toBeNull();
    expect(await stub.status(REQUEST_ID)).toMatchObject({ sealed_size: 0 });
  });

  it("serves status and no checkpoint before init", async () => {
    const { stub } = newEntity();
    expect(await stub.status(REQUEST_ID)).toEqual({
      entity_id: null,
      size: 0,
      sealed_size: 0,
      pending: 0,
      repo: null,
      head_sha: null,
      last_witness_size: null,
      last_witness_at: null,
    });
    await expectRejection(stub.getCheckpoint(null, REQUEST_ID), "not_found");
  });
});

describe("pending seal", () => {
  beforeAll(seedKeys);

  it("is signed once and pushed unchanged after a failed push", async () => {
    const { entityId, stub } = await initialized();
    await stub.appendBatch(makeEvents(entityId, 0, 2), REQUEST_ID);
    const real = artifactsRepoHost(env.ARTIFACTS);
    const broken: RepoHost = {
      ...real,
      get: async (name) => ({
        ...(await real.get(name)),
        push: () => Promise.reject(new Error("network down")),
      }),
    };

    const outcome = await runInDurableObject(
      stub,
      async (_: LedgerDO, state) => {
        let keyLoads = 0;
        const deps = (host: RepoHost): SealDeps => ({
          store: sqlLedgerStore(state.storage),
          host,
          loadKeys: () => {
            keyLoads += 1;
            return loadKeys();
          },
          originPrefix: env.ORIGIN_PREFIX,
          author: AUTHOR,
          now: Date.now,
          sleep: () => Promise.resolve(),
        });
        const first = await prepareSeal(deps(broken));
        if (first === null) throw new Error("nothing to seal");
        const failed = await pushPreparedSeal(deps(broken), first, noLog).then(
          () => "pushed",
          (err: unknown) => (err instanceof Error ? err.message : "?"),
        );
        const retry = await prepareSeal(deps(real));
        if (retry === null) throw new Error("pending seal lost");
        const head = await pushPreparedSeal(deps(real), retry, noLog);
        return { first: first.seal, retry: retry.seal, failed, head, keyLoads };
      },
    );

    expect(outcome.failed).toBe("network down");
    expect(outcome.keyLoads).toBe(1);
    expect(outcome.retry).toEqual(outcome.first);
    expect(await stub.getCheckpoint(2, REQUEST_ID)).toBe(outcome.first.note);
    using repo = await env.ARTIFACTS.get(`entity-${entityId}`);
    const [head] = await repo.log({ ref: "main", limit: 1 });
    expect(head).toMatchObject({
      hash: outcome.head.commit,
      committedAt: Math.floor(outcome.first.sealedAt / 1000),
    });
    expect(await pendingSealOf(stub)).toBeNull();
  });
});
