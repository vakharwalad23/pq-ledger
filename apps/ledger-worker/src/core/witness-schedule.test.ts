import assert from "node:assert/strict";
import { test } from "node:test";
import { nextWitnessAt } from "./witness-schedule.ts";

const at = (iso: string): number => Date.parse(iso);

test("next witness run is the coming hour:00 in the zone, never now", () => {
  const kolkata = { hour: 9, timeZone: "Asia/Kolkata" };
  const cases = [
    ["2026-11-29T00:00:00Z", "2026-11-29T03:30:00Z"],
    ["2026-11-29T03:29:59Z", "2026-11-29T03:30:00Z"],
    ["2026-11-29T03:30:00Z", "2026-11-30T03:30:00Z"],
    ["2026-11-29T20:00:00Z", "2026-11-30T03:30:00Z"],
  ] as const;
  for (const [now, next] of cases) {
    assert.equal(nextWitnessAt(at(now), kolkata), at(next), now);
  }
  assert.equal(
    nextWitnessAt(at("2026-12-31T23:59:59Z"), { hour: 0, timeZone: "UTC" }),
    at("2027-01-01T00:00:00Z"),
  );
});

test("next witness run follows the offset in force on its day", () => {
  const newYork = { hour: 9, timeZone: "America/New_York" };
  // DST ends 2026-11-01 and starts 2026-03-08
  assert.equal(
    nextWitnessAt(at("2026-10-31T14:00:00Z"), newYork),
    at("2026-11-01T14:00:00Z"),
  );
  assert.equal(
    nextWitnessAt(at("2026-03-07T15:00:00Z"), newYork),
    at("2026-03-08T13:00:00Z"),
  );
});
