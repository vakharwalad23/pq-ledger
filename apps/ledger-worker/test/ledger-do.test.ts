import {
  type Hash32,
  type JsonValue,
  type Receipt,
  asHash32,
  canonicalJson,
  frontierRoot,
  fromBase64,
  leafHash,
  merkleRoot,
  toBase64,
  verifyConsistency,
  verifyInclusion,
} from "@pq-ledger/crypto-ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sqlLedgerStore } from "../src/adapters/sql-store.ts";
import type { LedgerEvent } from "../src/core/event.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import { appendEvents } from "../src/service/ledger.ts";

const REQUEST_ID = "test-request";
const encoder = new TextEncoder();

interface Ledger {
  readonly entityId: string;
  readonly stub: DurableObjectStub<LedgerDO>;
}

function newLedger(): Ledger {
  const entityId = crypto.randomUUID();
  return { entityId, stub: env.LEDGER.getByName(entityId) };
}

function makeEvent(
  entityId: string,
  n: number,
  data: JsonValue = { n },
): LedgerEvent {
  return {
    event_id: `ev-${String(n)}`,
    entity_id: entityId,
    type: "record_created",
    data,
  };
}

function makeEvents(entityId: string, from: number, to: number): LedgerEvent[] {
  return Array.from({ length: to - from }, (_, i) =>
    makeEvent(entityId, from + i),
  );
}

function expectedLeaf(event: LedgerEvent): string {
  return toBase64(leafHash(encoder.encode(canonicalJson(event))));
}

function leavesOf(receipts: readonly Receipt[]): Hash32[] {
  return receipts.map(({ leaf_hash }) => asHash32(fromBase64(leaf_hash)));
}

// RpcPromise is a pipelining proxy: expect() reading its properties starts calls whose rejections go unhandled
function expectRejection(call: Promise<unknown>, code: string): Promise<void> {
  return expect(Promise.resolve(call)).rejects.toMatchObject({ code });
}

function storedFrontierRoot({ stub }: Ledger): Promise<string> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    toBase64(frontierRoot(sqlLedgerStore(state.storage).frontier())),
  );
}

function storedPayloads({ stub }: Ledger): Promise<(string | null)[]> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    state.storage.sql
      .exec<{ payload: string | null }>(
        "SELECT payload FROM entries ORDER BY seq",
      )
      .toArray()
      .map(({ payload }) => payload),
  );
}

describe("append", () => {
  it("assigns gapless seq from 0 and returns receipts", async () => {
    const { entityId, stub } = newLedger();
    const events = makeEvents(entityId, 0, 3);
    const receipts: Receipt[] = [];
    for (const event of events) {
      receipts.push(await stub.append(event, REQUEST_ID));
    }
    expect(receipts.map(({ seq }) => seq)).toEqual([0, 1, 2]);
    receipts.forEach((receipt, i) => {
      const event = events[i];
      if (event === undefined) throw new Error("missing event");
      expect(receipt).toMatchObject({
        entity_id: entityId,
        leaf_hash: expectedLeaf(event),
        prev_size: 0,
      });
      expect(receipt.received_at).toBeGreaterThan(0);
    });
  });

  it("stores canonical JSON payloads in full mode", async () => {
    const ledger = newLedger();
    await ledger.stub.append(makeEvent(ledger.entityId, 0), REQUEST_ID);
    expect(await storedPayloads(ledger)).toEqual([
      `{"data":{"n":0},"entity_id":"${ledger.entityId}","event_id":"ev-0","type":"record_created"}`,
    ]);
  });

  it("stores no payload in hash_only mode", async () => {
    const ledger = newLedger();
    const [result] = await runInDurableObject(
      ledger.stub,
      (_: LedgerDO, state) =>
        appendEvents(
          sqlLedgerStore(state.storage),
          [makeEvent(ledger.entityId, 0)],
          { payloadMode: "hash_only", now: () => 1 },
        ),
    );
    expect(result?.receipt.leaf_hash).toBe(
      expectedLeaf(makeEvent(ledger.entityId, 0)),
    );
    expect(await storedPayloads(ledger)).toEqual([null]);
  });

  it("serializes parallel appends without gaps", async () => {
    const { entityId, stub } = newLedger();
    const events = makeEvents(entityId, 0, 20);
    const receipts = await Promise.all(
      events.map((event) => stub.append(event, REQUEST_ID)),
    );
    expect(receipts.map(({ seq }) => seq).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i),
    );
    receipts.forEach((receipt, i) => {
      const event = events[i];
      if (event === undefined) throw new Error("missing event");
      expect(receipt.leaf_hash).toBe(expectedLeaf(event));
    });
  });

  it("returns the original receipt for a retried event_id", async () => {
    const { entityId, stub } = newLedger();
    const first = await stub.append(makeEvent(entityId, 0), REQUEST_ID);
    expect(await stub.append(makeEvent(entityId, 0), REQUEST_ID)).toEqual(
      first,
    );
    const batch = await stub.appendBatch(
      makeEvents(entityId, 0, 2),
      REQUEST_ID,
    );
    expect(batch[0]).toEqual(first);
    expect(batch[1]?.seq).toBe(1);
    expect(await stub.append(makeEvent(entityId, 1), REQUEST_ID)).toEqual(
      batch[1],
    );
  });

  it("rejects a reused event_id with different content", async () => {
    const { entityId, stub } = newLedger();
    await stub.append(makeEvent(entityId, 0), REQUEST_ID);
    await expectRejection(
      stub.append(makeEvent(entityId, 0, { n: 99 }), REQUEST_ID),
      "event_id_conflict",
    );
    expect((await stub.append(makeEvent(entityId, 1), REQUEST_ID)).seq).toBe(1);
  });

  it("rolls back the whole batch when one event fails", async () => {
    const { entityId, stub } = newLedger();
    const batch = [
      ...makeEvents(entityId, 0, 2),
      makeEvent(entityId, 0, { n: 99 }),
    ];
    await expectRejection(
      stub.appendBatch(batch, REQUEST_ID),
      "event_id_conflict",
    );
    await expectRejection(stub.getReceipt(0, REQUEST_ID), "not_found");
    expect((await stub.append(makeEvent(entityId, 5), REQUEST_ID)).seq).toBe(0);
  });

  it("rejects events for another entity", async () => {
    const { entityId, stub } = newLedger();
    await stub.append(makeEvent(entityId, 0), REQUEST_ID);
    await expectRejection(
      stub.append(makeEvent("other-entity", 1), REQUEST_ID),
      "entity_mismatch",
    );
    await expectRejection(
      stub.appendBatch(
        [makeEvent(entityId, 1), makeEvent("other-entity", 2)],
        REQUEST_ID,
      ),
      "entity_mismatch",
    );
  });

  it("rejects invalid events", async () => {
    const { entityId, stub } = newLedger();
    const invalid: unknown[] = [
      { entity_id: entityId, type: "x" },
      { event_id: "", entity_id: entityId },
      { event_id: "a" },
      makeEvent(entityId, 0, Number.NaN),
      makeEvent(entityId, 0, String.fromCharCode(0xd800)),
    ];
    for (const event of invalid) {
      await expectRejection(
        stub.append(event as LedgerEvent, REQUEST_ID),
        "invalid_event",
      );
    }
    await expectRejection(stub.appendBatch([], REQUEST_ID), "invalid_event");
  });

  it("records the latest checkpoint size as prev_size", async () => {
    const { entityId, stub } = newLedger();
    await stub.append(makeEvent(entityId, 0), REQUEST_ID);
    await runInDurableObject(stub, (_: LedgerDO, state) => {
      state.storage.sql.exec(
        "INSERT INTO checkpoints (size, root, note, commit_sha, created_at) VALUES (1, ?, 'note', 'sha', 0)",
        new Uint8Array(32),
      );
    });
    expect(
      (await stub.append(makeEvent(entityId, 1), REQUEST_ID)).prev_size,
    ).toBe(1);
    expect((await stub.getReceipt(0, REQUEST_ID)).prev_size).toBe(0);
  });

  it("keeps the frontier root equal to the Merkle root", async () => {
    const ledger = newLedger();
    const { entityId, stub } = ledger;
    const receipts = await stub.appendBatch(
      makeEvents(entityId, 0, 13),
      REQUEST_ID,
    );
    expect(await storedFrontierRoot(ledger)).toBe(
      toBase64(merkleRoot(leavesOf(receipts))),
    );
    for (const event of makeEvents(entityId, 13, 18)) {
      receipts.push(await stub.append(event, REQUEST_ID));
      expect(await storedFrontierRoot(ledger)).toBe(
        toBase64(merkleRoot(leavesOf(receipts))),
      );
    }
    receipts.push(
      ...(await stub.appendBatch(makeEvents(entityId, 18, 33), REQUEST_ID)),
    );
    expect(await storedFrontierRoot(ledger)).toBe(
      toBase64(merkleRoot(leavesOf(receipts))),
    );
  });
});

describe("reads", () => {
  it("serves receipts as issued", async () => {
    const { entityId, stub } = newLedger();
    const receipts = await stub.appendBatch(
      makeEvents(entityId, 0, 3),
      REQUEST_ID,
    );
    for (const receipt of receipts) {
      expect(await stub.getReceipt(receipt.seq, REQUEST_ID)).toEqual(receipt);
    }
  });

  it("serves inclusion and consistency proofs that verify", async () => {
    const { entityId, stub } = newLedger();
    const size = 10;
    const leaves = leavesOf(
      await stub.appendBatch(makeEvents(entityId, 0, size), REQUEST_ID),
    );
    const roots = Array.from({ length: size + 1 }, (_, n) =>
      merkleRoot(leaves.slice(0, n)),
    );
    const rootAt = (n: number): Hash32 => {
      const root = roots[n];
      if (root === undefined) throw new Error(`no root ${String(n)}`);
      return root;
    };
    for (let n = 1; n <= size; n++) {
      for (let seq = 0; seq < n; seq++) {
        const proof = await stub.getInclusionProof(seq, n, REQUEST_ID);
        expect(proof).toMatchObject({ entity_id: entityId, seq, size: n });
        const ok = verifyInclusion(
          asHash32(fromBase64(proof.leaf_hash)),
          seq,
          n,
          proof.proof.map((h) => asHash32(fromBase64(h))),
          rootAt(n),
        );
        expect(ok).toBe(true);
      }
    }
    for (let oldSize = 0; oldSize <= size; oldSize++) {
      for (let newSize = oldSize; newSize <= size; newSize++) {
        const proof = await stub.getConsistencyProof(
          oldSize,
          newSize,
          REQUEST_ID,
        );
        expect(proof).toMatchObject({
          entity_id: entityId,
          old_size: oldSize,
          new_size: newSize,
        });
        const ok = verifyConsistency(
          oldSize,
          newSize,
          proof.proof.map((h) => asHash32(fromBase64(h))),
          rootAt(oldSize),
          rootAt(newSize),
        );
        expect(ok).toBe(true);
      }
    }
  });

  it("rejects reads outside the tree", async () => {
    const { entityId, stub } = newLedger();
    await expectRejection(stub.getReceipt(0, REQUEST_ID), "not_found");
    await stub.appendBatch(makeEvents(entityId, 0, 3), REQUEST_ID);
    await expectRejection(stub.getReceipt(3, REQUEST_ID), "not_found");
    const outOfRange = [
      () => stub.getInclusionProof(3, 3, REQUEST_ID),
      () => stub.getInclusionProof(0, 4, REQUEST_ID),
      () => stub.getConsistencyProof(3, 2, REQUEST_ID),
      () => stub.getConsistencyProof(0, 4, REQUEST_ID),
    ];
    for (const read of outOfRange) {
      await expectRejection(read(), "invalid_range");
    }
  });
});
