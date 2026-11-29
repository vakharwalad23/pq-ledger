import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { artifactsRepoHost } from "../src/adapters/artifacts-repo.ts";
import { sqlLedgerStore } from "../src/adapters/sql-store.ts";
import { commitObject } from "../src/core/git-objects.ts";
import { MAIN_REF } from "../src/core/repo-files.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import type { MetaKey } from "../src/service/ledger.ts";
import {
  AUTHOR,
  REQUEST_ID,
  type Stub,
  WITNESS,
  newEntity,
  seedKeys,
} from "./support.ts";

const SEAL_FAILS = Number(env.ALERT_SEAL_FAILS);

type LogLine = Record<string, unknown>;

async function sealedLedger(): Promise<{ entityId: string; stub: Stub }> {
  const ledger = newEntity();
  const { entityId, stub } = ledger;
  await stub.init(entityId, WITNESS, REQUEST_ID);
  await stub.appendBatch(
    [0, 1].map((n) => ({ event_id: `ev-${String(n)}`, entity_id: entityId })),
    REQUEST_ID,
  );
  await runDurableObjectAlarm(stub);
  return ledger;
}

function metaOf(stub: Stub, key: MetaKey): Promise<string | null> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    sqlLedgerStore(state.storage).meta(key),
  );
}

function setMeta(stub: Stub, key: MetaKey, value: string): Promise<void> {
  return runInDurableObject(stub, (_: LedgerDO, state) => {
    sqlLedgerStore(state.storage).setMeta(key, value);
  });
}

// a commit on top of the ledger's HEAD that the ledger did not write
async function pushForeignCommit(entityId: string): Promise<void> {
  using repo = await artifactsRepoHost(env.ARTIFACTS).get(`entity-${entityId}`);
  const head = await repo.head();
  if (head === null) throw new Error("missing head");
  const foreign = commitObject({
    tree: head.tree,
    parents: [head.commit],
    author: AUTHOR,
    timestamp: Math.floor(Date.now() / 1000),
    message: "foreign",
  });
  await repo.push({ ref: MAIN_REF, oldOid: head.commit, newOid: foreign.oid }, [
    foreign,
  ]);
}

// the DO runs in the test isolate, so its console lines can be read back
function captureLogs(): (event: string) => LogLine[] {
  const lines: LogLine[] = [];
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line: unknown) => {
      lines.push(JSON.parse(String(line)) as LogLine);
    });
  }
  return (event) => lines.filter((line) => line.event === event);
}

describe("self-check", () => {
  beforeAll(seedKeys);

  it("is scheduled by the first alarm and passes on an intact ledger", async () => {
    const { stub } = await sealedLedger();
    const due = Number(await metaOf(stub, "self_check_due_at"));
    expect(due).toBeGreaterThan(Date.now());
    const alarm = await runInDurableObject(stub, (_: LedgerDO, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBeLessThanOrEqual(due);

    await setMeta(stub, "self_check_due_at", "0");
    await runDurableObjectAlarm(stub);
    expect(await metaOf(stub, "self_check_faults")).toBeNull();
    expect(await metaOf(stub, "active_alerts")).toBeNull();
    expect(Number(await metaOf(stub, "self_check_due_at"))).toBeGreaterThan(
      Date.now(),
    );
  });

  it("reports a moved HEAD and corrupted leaves and raises one alert", async () => {
    const { entityId, stub } = await sealedLedger();
    await pushForeignCommit(entityId);
    await runInDurableObject(stub, (_: LedgerDO, state) => {
      state.storage.sql.exec(
        "UPDATE entries SET leaf_hash = ? WHERE seq = 0",
        new Uint8Array(32),
      );
    });
    await setMeta(stub, "self_check_due_at", "0");
    await runDurableObjectAlarm(stub);
    expect(await metaOf(stub, "self_check_faults")).toBe(
      "head_moved,root_mismatch",
    );
    expect(await metaOf(stub, "active_alerts")).toBe("self_check_failed");
  });
});

describe("alerts", () => {
  beforeAll(seedKeys);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("failed seals raise seal_failing once at the threshold", async () => {
    const { entityId, stub } = await sealedLedger();
    await stub.appendBatch(
      [{ event_id: "ev-late", entity_id: entityId }],
      REQUEST_ID,
    );
    await pushForeignCommit(entityId);
    const events = captureLogs();
    for (let run = 1; run < SEAL_FAILS; run += 1) {
      await runDurableObjectAlarm(stub);
    }
    expect(await metaOf(stub, "seal_fail_streak")).toBe(String(SEAL_FAILS - 1));
    expect(await metaOf(stub, "active_alerts")).toBeNull();

    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);
    expect(await metaOf(stub, "active_alerts")).toBe("seal_failing");
    expect(events("alert_raised")).toEqual([
      expect.objectContaining({
        level: "error",
        entity_id: entityId,
        alert: "seal_failing",
        seal_fail_streak: SEAL_FAILS,
        backlog: 1,
      }),
    ]);
    expect(events("seal_fail").at(-1)).toMatchObject({
      pending: 1,
      error_code: "git_push_rejected",
    });
    expect(events("alert_email_fail")).toEqual([]);
  });

  it("a seal that fails before its push raises signing_failed at once", async () => {
    const { entityId, stub } = await sealedLedger();
    await stub.appendBatch(
      [{ event_id: "ev-late", entity_id: entityId }],
      REQUEST_ID,
    );
    await setMeta(stub, "pending_seal", "not json");
    await runDurableObjectAlarm(stub);
    expect(await metaOf(stub, "active_alerts")).toBe("signing_failed");
  });

  it("seal_ok carries the backlog and checkpoint count", async () => {
    const { entityId, stub } = newEntity();
    await stub.init(entityId, WITNESS, REQUEST_ID);
    await stub.appendBatch(
      [{ event_id: "ev-0", entity_id: entityId }],
      REQUEST_ID,
    );
    const events = captureLogs();
    await runDurableObjectAlarm(stub);
    expect(events("seal_ok")).toEqual([
      expect.objectContaining({ size: 1, pending: 0, checkpoint_count: 2 }),
    ]);
  });
});
