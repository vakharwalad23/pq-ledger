import {
  type Hash32,
  asHash32,
  fromBase64,
  toBase64,
} from "@pq-ledger/crypto-ts";
import { LedgerError } from "./errors.ts";

export interface SealPolicy {
  readonly intervalMs: number;
  readonly maxBatch: number;
}

// signed and timed once, then reused by every retry so the rebuilt commit has the same SHA
export interface PendingSeal {
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly root: Hash32;
  readonly note: string;
  readonly sealedAt: number;
}

// timed and merged once, then reused by every retry so the rebuilt cosign commit has the same SHA
export interface PendingCosign {
  readonly size: number;
  readonly at: number;
  // full checkpoints/<size>.cosig content: earlier lines plus the new ones
  readonly file: string;
  readonly witnesses: readonly string[];
}

// a full batch seals now; otherwise wait one interval so a burst lands in one commit
export function sealAlarmAt(
  pending: number,
  now: number,
  policy: SealPolicy,
): number | null {
  if (pending <= 0) return null;
  return pending >= policy.maxBatch ? now : now + policy.intervalMs;
}

export function encodePendingSeal(seal: PendingSeal): string {
  return JSON.stringify({
    from_seq: seal.fromSeq,
    to_seq: seal.toSeq,
    root: toBase64(seal.root),
    note: seal.note,
    sealed_at: seal.sealedAt,
  });
}

export function parsePendingSeal(text: string): PendingSeal {
  const { from_seq, to_seq, root, note, sealed_at } = parseRecord(
    text,
    "pending seal",
  );
  if (
    !isSeq(from_seq) ||
    !isSeq(to_seq) ||
    to_seq < from_seq ||
    !isSeq(sealed_at) ||
    typeof root !== "string" ||
    typeof note !== "string"
  ) {
    throw corrupt("pending seal");
  }
  return {
    fromSeq: from_seq,
    toSeq: to_seq,
    root: asHash32(fromBase64(root)),
    note,
    sealedAt: sealed_at,
  };
}

export function encodePendingCosign(cosign: PendingCosign): string {
  return JSON.stringify(cosign);
}

export function parsePendingCosign(text: string): PendingCosign {
  const { size, at, file, witnesses } = parseRecord(text, "pending cosign");
  if (
    !isSeq(size) ||
    !isSeq(at) ||
    typeof file !== "string" ||
    !Array.isArray(witnesses) ||
    !witnesses.every((name) => typeof name === "string")
  ) {
    throw corrupt("pending cosign");
  }
  return { size, at, file, witnesses };
}

// latest size each external witness cosigned, by witness name; null meta = none yet
export function parseCosignedSizes(
  text: string | null,
): ReadonlyMap<string, number> {
  if (text === null) return new Map();
  const entries = Object.entries(parseRecord(text, "cosigned sizes"));
  if (!entries.every(([, size]) => isSeq(size))) {
    throw corrupt("cosigned sizes");
  }
  return new Map(entries as [string, number][]);
}

export function encodeCosignedSizes(
  sizes: ReadonlyMap<string, number>,
): string {
  return JSON.stringify(Object.fromEntries(sizes));
}

function parseRecord(
  text: string,
  what: string,
): Readonly<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new LedgerError("corrupt_state", `${what} is not JSON`, { cause });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw corrupt(what);
  }
  return value as Readonly<Record<string, unknown>>;
}

function isSeq(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function corrupt(what: string): LedgerError {
  return new LedgerError("corrupt_state", `${what} record is malformed`);
}
