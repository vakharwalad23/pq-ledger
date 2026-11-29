import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEnvelope } from "./envelope.ts";
import { hasCode } from "./test-support.ts";

const ANY: ReadonlySet<string> = new Set();
const FULL = {
  event_id: "ev-1",
  type: "login",
  entity_id: "e1",
  ts: 1_800_000_000_000,
  actor: "user-7",
  ip: "203.0.113.9",
  device: "ios",
  data: { ok: true, n: [1, 2] },
};

test("envelope accepts full and minimal events unchanged", () => {
  assert.deepEqual(checkEnvelope(FULL, "e1", ANY), FULL);
  const minimal = { event_id: "a", type: "t", entity_id: "e1", ts: 0 };
  assert.deepEqual(checkEnvelope(minimal, "e1", ANY), minimal);
});

test("envelope rejects bad shapes", () => {
  const bad: unknown[] = [
    null,
    [],
    "x",
    { ...FULL, extra: 1 },
    { ...FULL, event_id: "" },
    { ...FULL, event_id: 7 },
    { ...FULL, type: "" },
    { ...FULL, actor: 1 },
    { ...FULL, ip: null },
    { ...FULL, entity_id: "e2" },
    { event_id: "a", type: "t", entity_id: "e1" },
    { ...FULL, ts: -1 },
    { ...FULL, ts: 1.5 },
    { ...FULL, ts: "2026-01-01" },
  ];
  for (const input of bad) {
    assert.throws(
      () => checkEnvelope(input, "e1", ANY),
      hasCode("invalid_event"),
      JSON.stringify(input),
    );
  }
});

test("envelope enforces EVENT_TYPES when set", () => {
  const types = new Set(["login", "payment"]);
  assert.deepEqual(checkEnvelope(FULL, "e1", types), FULL);
  assert.throws(
    () => checkEnvelope({ ...FULL, type: "other" }, "e1", types),
    hasCode("invalid_event"),
  );
});
