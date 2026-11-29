import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseEventTypes,
  parseExternalWitnesses,
  parsePositiveInt,
  parseWitnessSchedule,
} from "./config.ts";
import { hasCode } from "./core/test-support.ts";

const VKEY = "witness.example/a+01020304+BAAA";

test("external witnesses: empty disables, entries need https url and vkey, names unique", () => {
  assert.deepEqual(parseExternalWitnesses(""), []);
  assert.deepEqual(
    parseExternalWitnesses(
      JSON.stringify([{ url: "https://w.example/sub/", vkey: VKEY }]),
    ),
    [{ name: "witness.example/a", url: "https://w.example/sub", vkey: VKEY }],
  );
  for (const bad of [
    "not json",
    "{}",
    "[1]",
    JSON.stringify([{ url: "http://w.example", vkey: VKEY }]),
    JSON.stringify([{ url: "https://w.example" }]),
    JSON.stringify([{ url: "https://w.example", vkey: "+id+key" }]),
    JSON.stringify([
      { url: "https://a.example", vkey: VKEY },
      { url: "https://b.example", vkey: VKEY },
    ]),
  ]) {
    assert.throws(
      () => parseExternalWitnesses(bad),
      hasCode("invalid_config"),
      bad,
    );
  }
});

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
