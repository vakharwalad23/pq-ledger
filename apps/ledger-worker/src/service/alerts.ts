import {
  type AlarmOutcome,
  type AlertState,
  type AlertThresholds,
  type AlertUpdate,
  isAlertKind,
  nextAlerts,
} from "../core/alerts.ts";
import { type LedgerStore, type MetaKey, numericMeta } from "./ledger.ts";

const FLAG = "1";
const LIST_SEPARATOR = ",";

export function updateAlerts(
  store: LedgerStore,
  outcome: AlarmOutcome,
  thresholds: AlertThresholds,
): AlertUpdate {
  return store.transaction(() => {
    const update = nextAlerts(loadAlertState(store), outcome, thresholds);
    saveAlertState(store, update.state);
    return update;
  });
}

function loadAlertState(store: LedgerStore): AlertState {
  return {
    sealFailStreak: numericMeta(store, "seal_fail_streak") ?? 0,
    signFailed: store.meta("sign_failed") === FLAG,
    witnessFailed: store.meta("witness_failed") === FLAG,
    selfCheckFaults: readList(store, "self_check_faults"),
    active: readList(store, "active_alerts").filter(isAlertKind),
  };
}

function saveAlertState(store: LedgerStore, state: AlertState): void {
  writeMeta(
    store,
    "seal_fail_streak",
    state.sealFailStreak === 0 ? null : String(state.sealFailStreak),
  );
  writeMeta(store, "sign_failed", state.signFailed ? FLAG : null);
  writeMeta(store, "witness_failed", state.witnessFailed ? FLAG : null);
  writeMeta(store, "self_check_faults", joinList(state.selfCheckFaults));
  writeMeta(store, "active_alerts", joinList(state.active));
}

// every alarm run lands here: skip unchanged rows so a quiet ledger writes nothing
function writeMeta(
  store: LedgerStore,
  key: MetaKey,
  value: string | null,
): void {
  if (store.meta(key) === value) return;
  if (value === null) store.deleteMeta(key);
  else store.setMeta(key, value);
}

function readList(store: LedgerStore, key: MetaKey): string[] {
  return store.meta(key)?.split(LIST_SEPARATOR) ?? [];
}

function joinList(items: readonly string[]): string | null {
  return items.length === 0 ? null : items.join(LIST_SEPARATOR);
}
