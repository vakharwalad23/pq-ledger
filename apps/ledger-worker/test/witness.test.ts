import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { sqlLedgerStore } from "../src/adapters/sql-store.ts";
import { witnessMessage } from "../src/core/witness-email.ts";
import { nextWitnessAt } from "../src/core/witness-schedule.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import { readStatus } from "../src/service/ledger.ts";
import {
  type SendWitnessEmail,
  type WitnessDeps,
  checkpointToEmail,
  claimWitnessRun,
  sendCheckpoint,
  updateWitnessEmail,
  witnessDueAt,
} from "../src/service/witness.ts";
import {
  NOW,
  REQUEST_ID,
  type Stub,
  WITNESS,
  WITNESS_SCHEDULE,
  expectRejection,
  newEntity,
  provisionIn,
  seedKeys,
} from "./support.ts";

const VERIFY_URL = "https://ledger.example.com/verify";
const FIRST_RUN = nextWitnessAt(NOW, WITNESS_SCHEDULE);
const NEW_WITNESS = "new@example.com";

type Sent = Parameters<SendWitnessEmail>[0];

interface Harness {
  readonly deps: WitnessDeps;
  readonly sent: Sent[];
  readonly setNow: (now: number) => void;
}

// runs fn inside a provisioned ledger with a fake mailer and a settable clock
async function withWitness(
  fn: (harness: Harness) => Promise<void> | void,
  failSend = false,
): Promise<void> {
  const { entityId, stub } = newEntity();
  await provisionIn(stub, entityId);
  await runInDurableObject(stub, async (_: LedgerDO, state) => {
    let now = NOW;
    const sent: Sent[] = [];
    const deps: WitnessDeps = {
      store: sqlLedgerStore(state.storage),
      sendEmail: (message) => {
        if (failSend) return Promise.reject(new Error("mailbox unavailable"));
        sent.push(message);
        return Promise.resolve();
      },
      witnessSchedule: WITNESS_SCHEDULE,
      verifyUrl: VERIFY_URL,
      now: () => now,
    };
    await fn({ deps, sent, setNow: (next) => (now = next) });
  });
}

function witnessDueOf(stub: Stub): Promise<number | null> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    witnessDueAt(sqlLedgerStore(state.storage)),
  );
}

describe("witness job", () => {
  it("sends the latest checkpoint once a run is due, then waits for a newer one", () =>
    withWitness(async ({ deps, sent, setNow }) => {
      const { store } = deps;
      expect(witnessDueAt(store)).toBe(FIRST_RUN);
      expect(claimWitnessRun(deps)).toBe(false);

      setNow(FIRST_RUN);
      expect(claimWitnessRun(deps)).toBe(true);
      const checkpoint = checkpointToEmail(store);
      if (checkpoint === null) throw new Error("nothing to email");
      expect(checkpoint.size).toBe(0);
      expect(witnessDueAt(store)).toBe(
        nextWitnessAt(FIRST_RUN, WITNESS_SCHEDULE),
      );
      expect(await sendCheckpoint(deps, checkpoint)).toEqual({
        size: 0,
        to: WITNESS,
      });
      const entityId = store.entityId() ?? "";
      expect(sent).toEqual([
        {
          to: WITNESS,
          ...witnessMessage({ entityId, ...checkpoint }, VERIFY_URL),
        },
      ]);
      expect(readStatus(store)).toMatchObject({
        last_witness_size: 0,
        last_witness_at: FIRST_RUN,
      });

      const nextRun = nextWitnessAt(FIRST_RUN, WITNESS_SCHEDULE);
      setNow(nextRun);
      expect(claimWitnessRun(deps)).toBe(true);
      expect(checkpointToEmail(store)).toBeNull();
      expect(witnessDueAt(store)).toBe(
        nextWitnessAt(nextRun, WITNESS_SCHEDULE),
      );
    }));

  it("a failed send keeps the witness history and waits for the next run", () =>
    withWitness(async ({ deps, setNow }) => {
      setNow(FIRST_RUN);
      expect(claimWitnessRun(deps)).toBe(true);
      const checkpoint = checkpointToEmail(deps.store);
      if (checkpoint === null) throw new Error("nothing to email");
      await expect(sendCheckpoint(deps, checkpoint)).rejects.toMatchObject({
        code: "email_send_failed",
      });
      expect(readStatus(deps.store).last_witness_size).toBeNull();
      expect(witnessDueAt(deps.store)).toBe(
        nextWitnessAt(FIRST_RUN, WITNESS_SCHEDULE),
      );
    }, true));

  it("a new witness address restarts the history, the same address keeps it", () =>
    withWitness(async ({ deps, setNow }) => {
      setNow(FIRST_RUN);
      expect(claimWitnessRun(deps)).toBe(true);
      const checkpoint = checkpointToEmail(deps.store);
      if (checkpoint === null) throw new Error("nothing to email");
      await sendCheckpoint(deps, checkpoint);

      expect(updateWitnessEmail(deps, WITNESS)).toBe(false);
      expect(readStatus(deps.store).last_witness_size).toBe(0);
      expect(updateWitnessEmail(deps, NEW_WITNESS)).toBe(true);
      expect(readStatus(deps.store)).toMatchObject({
        last_witness_size: null,
        last_witness_at: null,
      });
      expect(() => updateWitnessEmail(deps, "not-an-address")).toThrow(
        expect.objectContaining({ code: "invalid_email" }),
      );

      setNow(nextWitnessAt(FIRST_RUN, WITNESS_SCHEDULE));
      expect(claimWitnessRun(deps)).toBe(true);
      expect(checkpointToEmail(deps.store)?.size).toBe(0);
    }));
});

describe("witness RPC and alarm", () => {
  beforeAll(seedKeys);

  it("setWitnessEmail and resendWitness need an initialized ledger", async () => {
    const { stub } = newEntity();
    await expectRejection(
      stub.setWitnessEmail(WITNESS, REQUEST_ID),
      "not_found",
    );
    await expectRejection(stub.resendWitness(REQUEST_ID), "not_found");
  });

  it("resend mails the latest checkpoint now through the EMAIL binding", async () => {
    const { entityId, stub } = newEntity();
    await stub.init(entityId, WITNESS, REQUEST_ID);
    const before = Date.now();
    expect(await stub.resendWitness(REQUEST_ID)).toEqual({ size: 0 });
    const status = await stub.status(REQUEST_ID);
    expect(status.last_witness_size).toBe(0);
    expect(status.last_witness_at).toBeGreaterThanOrEqual(before);

    await stub.setWitnessEmail(NEW_WITNESS, REQUEST_ID);
    expect(await stub.status(REQUEST_ID)).toMatchObject({
      last_witness_size: null,
      last_witness_at: null,
    });
  });

  it("an alarm before the witness run sends nothing and keeps the run", async () => {
    const { entityId, stub } = newEntity();
    await stub.init(entityId, WITNESS, REQUEST_ID);
    const due = await witnessDueOf(stub);
    expect(due).toBeGreaterThan(Date.now());
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.status(REQUEST_ID)).last_witness_size).toBeNull();
    expect(
      await runInDurableObject(stub, (_: LedgerDO, state) =>
        state.storage.getAlarm(),
      ),
    ).toBe(due);
  });

  it("a due alarm seals first, then witnesses the new checkpoint", async () => {
    const { entityId, stub } = newEntity();
    await stub.init(entityId, WITNESS, REQUEST_ID);
    await stub.appendBatch(
      [0, 1].map((n) => ({ event_id: `ev-${String(n)}`, entity_id: entityId })),
      REQUEST_ID,
    );
    await runInDurableObject(stub, (_: LedgerDO, state) => {
      sqlLedgerStore(state.storage).setMeta("witness_due_at", "0");
    });
    const before = Date.now();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.status(REQUEST_ID)).toMatchObject({
      sealed_size: 2,
      last_witness_size: 2,
    });
    const alarm = await runInDurableObject(stub, (_: LedgerDO, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBeGreaterThan(before);
    expect(alarm).toBe(await witnessDueOf(stub));
  });
});
