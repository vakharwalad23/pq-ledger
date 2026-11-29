import { checkWitnessEmail } from "../core/entity.ts";
import { LedgerError, describeError } from "../core/errors.ts";
import { type WitnessMessage, witnessMessage } from "../core/witness-email.ts";
import {
  type WitnessSchedule,
  nextWitnessAt,
} from "../core/witness-schedule.ts";
import { type CheckpointRow, type LedgerStore, numericMeta } from "./ledger.ts";

export type SendWitnessEmail = (
  message: WitnessMessage & { readonly to: string },
) => Promise<void>;

export interface WitnessDeps {
  readonly store: LedgerStore;
  readonly sendEmail: SendWitnessEmail;
  readonly witnessSchedule: WitnessSchedule;
  readonly verifyUrl: string;
  readonly now: () => number;
}

export interface WitnessSent {
  readonly size: number;
  readonly to: string;
}

// a new address holds no checkpoint yet, so its witness history restarts; returns whether it changed
export function recordWitnessEmail(
  store: LedgerStore,
  email: string,
  firstRunAt: number,
): boolean {
  const changed = store.meta("witness_email") !== email;
  if (changed) {
    store.setMeta("witness_email", email);
    store.deleteMeta("last_witness_size");
    store.deleteMeta("last_witness_at");
  }
  if (store.meta("witness_due_at") === null) {
    store.setMeta("witness_due_at", String(firstRunAt));
  }
  return changed;
}

export function updateWitnessEmail(
  deps: WitnessDeps,
  emailInput: string,
): boolean {
  const email = checkWitnessEmail(emailInput);
  const { store } = deps;
  return store.transaction(() => {
    if (store.meta("repo_name") === null) {
      throw new LedgerError("not_found", "ledger is not initialized");
    }
    const firstRunAt = nextWitnessAt(deps.now(), deps.witnessSchedule);
    return recordWitnessEmail(store, email, firstRunAt);
  });
}

export function witnessDueAt(store: LedgerStore): number | null {
  return numericMeta(store, "witness_due_at");
}

// claims the daily run before sending: a failed send waits for the next day instead of looping the alarm
export function claimWitnessRun(deps: WitnessDeps): boolean {
  const { store } = deps;
  const now = deps.now();
  const due = witnessDueAt(store);
  if (due === null || now < due) return false;
  store.setMeta(
    "witness_due_at",
    String(nextWitnessAt(now, deps.witnessSchedule)),
  );
  return true;
}

// the latest checkpoint, unless the witness inbox already holds it
export function checkpointToEmail(store: LedgerStore): CheckpointRow | null {
  const checkpoint = store.checkpoint(null);
  const witnessed = numericMeta(store, "last_witness_size");
  if (checkpoint === null) return null;
  return witnessed !== null && checkpoint.size <= witnessed ? null : checkpoint;
}

export async function sendCheckpoint(
  deps: WitnessDeps,
  checkpoint: CheckpointRow,
): Promise<WitnessSent> {
  const { store } = deps;
  const entityId = store.entityId();
  const to = store.meta("witness_email");
  if (entityId === null || to === null) {
    throw new LedgerError("not_found", "ledger has no witness email");
  }
  const message = witnessMessage({ entityId, ...checkpoint }, deps.verifyUrl);
  try {
    await deps.sendEmail({ to, ...message });
  } catch (cause) {
    throw new LedgerError(
      "email_send_failed",
      `witness email not sent: ${describeError(cause).error}`,
      { cause },
    );
  }
  store.transaction(() => {
    // the address may have changed during the send; the new one has not seen this checkpoint
    if (store.meta("witness_email") !== to) return;
    store.setMeta("last_witness_size", String(checkpoint.size));
    store.setMeta("last_witness_at", String(deps.now()));
  });
  return { size: checkpoint.size, to };
}
