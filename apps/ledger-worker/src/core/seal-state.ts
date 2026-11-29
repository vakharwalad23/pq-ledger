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
  const value = parseJson(text);
  if (typeof value !== "object" || value === null) throw corrupt();
  const { from_seq, to_seq, root, note, sealed_at } = value as Record<
    string,
    unknown
  >;
  if (
    !isSeq(from_seq) ||
    !isSeq(to_seq) ||
    to_seq < from_seq ||
    !isSeq(sealed_at) ||
    typeof root !== "string" ||
    typeof note !== "string"
  ) {
    throw corrupt();
  }
  return {
    fromSeq: from_seq,
    toSeq: to_seq,
    root: asHash32(fromBase64(root)),
    note,
    sealedAt: sealed_at,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new LedgerError("corrupt_state", "pending seal is not JSON", {
      cause,
    });
  }
}

function isSeq(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function corrupt(): LedgerError {
  return new LedgerError("corrupt_state", "pending seal record is malformed");
}
