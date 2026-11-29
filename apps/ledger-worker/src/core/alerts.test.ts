import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AlarmOutcome,
  type AlertState,
  alertMessage,
  nextAlerts,
} from "./alerts.ts";

const THRESHOLDS = { sealFails: 3, backlog: 10 };
const CLEAR: AlertState = {
  sealFailStreak: 0,
  signFailed: false,
  witnessFailed: false,
  selfCheckFaults: [],
  active: [],
};
const IDLE: AlarmOutcome = {
  seal: "idle",
  witness: "idle",
  selfCheckFaults: null,
  backlog: 0,
};

function run(
  state: AlertState,
  outcomes: readonly Partial<AlarmOutcome>[],
): ReturnType<typeof nextAlerts>[] {
  let current = state;
  return outcomes.map((outcome) => {
    const update = nextAlerts(current, { ...IDLE, ...outcome }, THRESHOLDS);
    current = update.state;
    return update;
  });
}

test("seal failures raise once at the threshold and clear on the next seal", () => {
  const updates = run(CLEAR, [
    { seal: "push_failed" },
    { seal: "push_failed" },
    { seal: "push_failed" },
    { seal: "push_failed" },
    { seal: "sealed" },
  ]);
  assert.deepEqual(
    updates.map(({ raised, cleared }) => [raised, cleared]),
    [
      [[], []],
      [[], []],
      [["seal_failing"], []],
      [[], []],
      [[], ["seal_failing"]],
    ],
  );
  assert.equal(updates[3]?.state.sealFailStreak, 4);
  assert.equal(updates[4]?.state.sealFailStreak, 0);
});

test("a signing failure alerts at once and clears when signing works again", () => {
  const [signed, pushed] = run(CLEAR, [
    { seal: "sign_failed" },
    { seal: "push_failed" },
  ]);
  assert.deepEqual(signed?.raised, ["signing_failed"]);
  assert.deepEqual(pushed?.cleared, ["signing_failed"]);
  assert.equal(pushed.state.sealFailStreak, 2);
});

test("backlog alerts only above the threshold", () => {
  const [at, above, below] = run(CLEAR, [
    { backlog: 10 },
    { backlog: 11 },
    { backlog: 0 },
  ]);
  assert.deepEqual(at?.raised, []);
  assert.deepEqual(above?.raised, ["backlog"]);
  assert.deepEqual(below?.cleared, ["backlog"]);
});

test("witness and self-check results hold until their job runs again", () => {
  const updates = run(CLEAR, [
    { witness: "failed", selfCheckFaults: ["head_moved"] },
    { seal: "sealed" },
    { witness: "sent", selfCheckFaults: [] },
  ]);
  assert.deepEqual(updates[0]?.raised, [
    "witness_failing",
    "self_check_failed",
  ]);
  assert.deepEqual(updates[1]?.state.active, [
    "witness_failing",
    "self_check_failed",
  ]);
  assert.deepEqual(updates[1].raised, []);
  assert.deepEqual(updates[2]?.cleared, [
    "witness_failing",
    "self_check_failed",
  ]);
});

test("alert email names the entity, each raised alert and its detail", () => {
  const state = { ...CLEAR, selfCheckFaults: ["head_moved", "root_mismatch"] };
  const { subject, text } = alertMessage(
    "acct_42",
    ["backlog", "self_check_failed"],
    state,
    1500,
  );
  assert.equal(subject, "Ledger alert: acct_42 backlog, self_check_failed");
  for (const part of [
    "- backlog: 1500 entries",
    "- self_check_failed: self-check faults: head_moved, root_mismatch",
    "entity_id acct_42",
  ]) {
    assert.ok(text.includes(part), part);
  }
});
