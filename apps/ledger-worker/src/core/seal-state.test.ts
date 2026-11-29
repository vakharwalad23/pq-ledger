import assert from "node:assert/strict";
import { test } from "node:test";
import { asHash32 } from "@pq-ledger/crypto-ts";
import {
  encodeCosignedSizes,
  encodePendingCosign,
  encodePendingSeal,
  parseCosignedSizes,
  parsePendingCosign,
  parsePendingSeal,
  sealAlarmAt,
} from "./seal-state.ts";
import { hasCode } from "./test-support.ts";

const POLICY = { intervalMs: 5000, maxBatch: 3 };

test("seal alarm waits one interval until a batch is full", () => {
  assert.equal(sealAlarmAt(0, 100, POLICY), null);
  assert.equal(sealAlarmAt(1, 100, POLICY), 5100);
  assert.equal(sealAlarmAt(2, 100, POLICY), 5100);
  assert.equal(sealAlarmAt(3, 100, POLICY), 100);
});

test("pending seal round-trips and rejects malformed records", () => {
  const seal = {
    fromSeq: 3,
    toSeq: 4,
    root: asHash32(new Uint8Array(32).fill(7)),
    note: "origin\n5\nroot\n\n- sig\n",
    sealedAt: 1_764_000_000_123,
  };
  assert.deepEqual(parsePendingSeal(encodePendingSeal(seal)), seal);
  const good = JSON.parse(encodePendingSeal(seal)) as Record<string, unknown>;
  for (const bad of [
    "{",
    "null",
    JSON.stringify({ ...good, to_seq: 2 }),
    JSON.stringify({ ...good, from_seq: -1 }),
    JSON.stringify({ ...good, note: 1 }),
  ]) {
    assert.throws(() => parsePendingSeal(bad), hasCode("corrupt_state"), bad);
  }
});

test("pending cosign and cosigned sizes round-trip and reject malformed records", () => {
  const cosign = { size: 4, at: 100, file: "LINE\n", witnesses: ["w"] };
  assert.deepEqual(parsePendingCosign(encodePendingCosign(cosign)), cosign);
  const sizes = new Map([["w", 4]]);
  assert.deepEqual(parseCosignedSizes(encodeCosignedSizes(sizes)), sizes);
  assert.deepEqual(parseCosignedSizes(null), new Map());
  for (const bad of [
    "x",
    "[]",
    '{"size":4}',
    '{"size":-1,"at":1,"file":"","witnesses":[]}',
  ]) {
    assert.throws(() => parsePendingCosign(bad), hasCode("corrupt_state"), bad);
  }
  assert.throws(
    () => parseCosignedSizes('{"w":"4"}'),
    hasCode("corrupt_state"),
  );
});
