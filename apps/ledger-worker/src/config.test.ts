import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseEventTypes,
  parsePositiveInt,
  parseWitnessSchedule,
} from "./config.ts";
import { hasCode } from "./core/test-support.ts";

test("positive integer config rejects zero, signs, decimals and junk", () => {
  assert.equal(parsePositiveInt("MAX_BATCH", "500"), 500);
  for (const bad of ["", "0", "-1", "+5", "1.5", "05", "1e3", "abc"]) {
    assert.throws(
      () => parsePositiveInt("MAX_BATCH", bad),
      hasCode("invalid_config"),
      bad,
    );
  }
});

test("witness schedule takes an hour 0-23 and an IANA zone", () => {
  assert.deepEqual(parseWitnessSchedule("9", "Asia/Kolkata"), {
    hour: 9,
    timeZone: "Asia/Kolkata",
  });
  assert.equal(parseWitnessSchedule("23", "UTC").hour, 23);
  for (const [hour, zone] of [
    ["24", "UTC"],
    ["-1", "UTC"],
    ["", "UTC"],
    ["9", "Mars/Olympus"],
    ["9", ""],
  ] as const) {
    assert.throws(
      () => parseWitnessSchedule(hour, zone),
      hasCode("invalid_config"),
      `${hour} ${zone}`,
    );
  }
});

test("event types split on commas, trimmed, empty means any", () => {
  assert.deepEqual(parseEventTypes(""), new Set());
  assert.deepEqual(parseEventTypes(" , "), new Set());
  assert.deepEqual(
    parseEventTypes("login, payment ,login"),
    new Set(["login", "payment"]),
  );
});
