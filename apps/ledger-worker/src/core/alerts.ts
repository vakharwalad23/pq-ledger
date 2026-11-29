export const ALERT_KINDS = [
  "seal_failing",
  "signing_failed",
  "backlog",
  "witness_failing",
  "self_check_failed",
] as const;

export type AlertKind = (typeof ALERT_KINDS)[number];

// sign_failed: the seal failed before a pending seal was saved (keys, signing); push_failed: after it
export type SealOutcome = "idle" | "sealed" | "sign_failed" | "push_failed";

export type WitnessOutcome = "idle" | "sent" | "failed";

export interface AlertThresholds {
  // consecutive failed seal runs
  readonly sealFails: number;
  // unsealed entries
  readonly backlog: number;
}

export interface AlertState {
  readonly sealFailStreak: number;
  readonly signFailed: boolean;
  readonly witnessFailed: boolean;
  readonly selfCheckFaults: readonly string[];
  readonly active: readonly AlertKind[];
}

export interface AlarmOutcome {
  readonly seal: SealOutcome;
  readonly witness: WitnessOutcome;
  // null: the self-check did not run, keep the last result
  readonly selfCheckFaults: readonly string[] | null;
  readonly backlog: number;
}

export interface AlertUpdate {
  readonly state: AlertState;
  readonly raised: readonly AlertKind[];
  readonly cleared: readonly AlertKind[];
}

export interface AlertMessage {
  readonly subject: string;
  readonly text: string;
}

export function isSealFailure(outcome: SealOutcome): boolean {
  return outcome === "sign_failed" || outcome === "push_failed";
}

export function isAlertKind(value: string): value is AlertKind {
  return (ALERT_KINDS as readonly string[]).includes(value);
}

// raised and cleared only on change, so a long outage alerts once instead of every retry
export function nextAlerts(
  previous: AlertState,
  outcome: AlarmOutcome,
  thresholds: AlertThresholds,
): AlertUpdate {
  const failed = isSealFailure(outcome.seal);
  const sealFailStreak = failed ? previous.sealFailStreak + 1 : 0;
  const signFailed = outcome.seal === "sign_failed";
  const witnessFailed =
    outcome.witness === "idle"
      ? previous.witnessFailed
      : outcome.witness === "failed";
  const selfCheckFaults = outcome.selfCheckFaults ?? previous.selfCheckFaults;
  const conditions: Record<AlertKind, boolean> = {
    seal_failing: sealFailStreak >= thresholds.sealFails,
    signing_failed: signFailed,
    backlog: outcome.backlog > thresholds.backlog,
    witness_failing: witnessFailed,
    self_check_failed: selfCheckFaults.length > 0,
  };
  const active = ALERT_KINDS.filter((kind) => conditions[kind]);
  return {
    state: {
      sealFailStreak,
      signFailed,
      witnessFailed,
      selfCheckFaults,
      active,
    },
    raised: active.filter((kind) => !previous.active.includes(kind)),
    cleared: previous.active.filter((kind) => !active.includes(kind)),
  };
}

export function alertMessage(
  entityId: string,
  raised: readonly AlertKind[],
  state: AlertState,
  backlog: number,
): AlertMessage {
  const details: Record<AlertKind, string> = {
    seal_failing: `${String(state.sealFailStreak)} seal runs in a row failed`,
    signing_failed: "signing the checkpoint failed (keys or signer config)",
    backlog: `${String(backlog)} entries are waiting to be sealed`,
    witness_failing: "the daily witness email was not sent",
    self_check_failed: `self-check faults: ${state.selfCheckFaults.join(", ")}`,
  };
  const lines = raised.map((kind) => `- ${kind}: ${details[kind]}`);
  return {
    subject: `Ledger alert: ${entityId} ${raised.join(", ")}`,
    text: `Alerts raised for ledger ${entityId}:

${lines.join("\n")}

Find the cause in Workers Logs: event alert_raised, entity_id ${entityId}.
`,
  };
}
