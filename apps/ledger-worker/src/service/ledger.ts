import {
  type ConsistencyProof,
  type Frontier,
  type Hash32,
  type InclusionProof,
  type Receipt,
  appendLeaf,
  consistencyProof,
  inclusionProof,
  toBase64,
} from "@pq-ledger/crypto-ts";
import { LedgerError } from "../core/errors.ts";
import { type CanonicalEvent, canonicalizeEvent } from "../core/event.ts";

export type PayloadMode = "full" | "hash_only";

export interface EntryRow {
  readonly seq: number;
  readonly eventId: string;
  readonly leafHash: Hash32;
  readonly payload: string | null;
  readonly receivedAt: number;
  readonly prevSize: number;
}

export interface LedgerStore {
  transaction<T>(fn: () => T): T;
  entityId(): string | null;
  setEntityId(entityId: string): void;
  frontier(): Frontier;
  // frontier is the stored one plus this entry's leaf
  appendEntry(entry: EntryRow, frontier: Frontier): void;
  entry(seq: number): EntryRow | null;
  entryByEventId(eventId: string): EntryRow | null;
  leafHashes(size: number): Hash32[];
  latestCheckpointSize(): number;
}

export interface AppendOptions {
  readonly payloadMode: PayloadMode;
  readonly now: () => number;
}

export interface AppendResult {
  readonly receipt: Receipt;
  readonly duplicate: boolean;
}

export function appendEvents(
  store: LedgerStore,
  events: readonly unknown[],
  options: AppendOptions,
): AppendResult[] {
  const [first, ...rest] = events.map(canonicalizeEvent);
  if (first === undefined) {
    throw new LedgerError("invalid_event", "at least one event is required");
  }
  // sync transaction keeps seq assignment, insert and frontier update atomic under DO input gates
  return store.transaction(() => {
    const entityId = pinEntity(store, first.entityId);
    const prevSize = store.latestCheckpointSize();
    const receivedAt = options.now();
    let frontier = store.frontier();
    return [first, ...rest].map((event) => {
      checkEntity(entityId, event);
      const existing = store.entryByEventId(event.eventId);
      if (existing !== null) {
        return {
          receipt: retryReceipt(entityId, existing, event),
          duplicate: true,
        };
      }
      frontier = appendLeaf(frontier, event.leafHash);
      const entry: EntryRow = {
        seq: frontier.size - 1,
        eventId: event.eventId,
        leafHash: event.leafHash,
        payload: options.payloadMode === "full" ? event.json : null,
        receivedAt,
        prevSize,
      };
      store.appendEntry(entry, frontier);
      return { receipt: toReceipt(entityId, entry), duplicate: false };
    });
  });
}

export function readReceipt(store: LedgerStore, seq: number): Receipt {
  const entityId = requireEntity(store);
  const entry = store.entry(seq);
  if (entry === null) {
    throw new LedgerError("not_found", `no entry at seq ${String(seq)}`);
  }
  return toReceipt(entityId, entry);
}

export function readInclusionProof(
  store: LedgerStore,
  seq: number,
  size: number,
): InclusionProof {
  const entityId = requireEntity(store);
  const leaves = store.leafHashes(size);
  const proof = inclusionProof(leaves, seq, size).map(toBase64);
  const leaf = leaves[seq];
  if (leaf === undefined) {
    throw new LedgerError("not_found", `no entry at seq ${String(seq)}`);
  }
  return { entity_id: entityId, seq, size, leaf_hash: toBase64(leaf), proof };
}

export function readConsistencyProof(
  store: LedgerStore,
  oldSize: number,
  newSize: number,
): ConsistencyProof {
  const entityId = requireEntity(store);
  const proof = consistencyProof(store.leafHashes(newSize), oldSize, newSize);
  return {
    entity_id: entityId,
    old_size: oldSize,
    new_size: newSize,
    proof: proof.map(toBase64),
  };
}

// one DO serves one entity; the first write pins it so a misrouted event cannot land here
function pinEntity(store: LedgerStore, entityId: string): string {
  const pinned = store.entityId();
  if (pinned !== null) return pinned;
  store.setEntityId(entityId);
  return entityId;
}

function checkEntity(entityId: string, event: CanonicalEvent): void {
  if (event.entityId !== entityId) {
    throw new LedgerError(
      "entity_mismatch",
      `event for ${event.entityId} sent to ledger ${entityId}`,
    );
  }
}

function retryReceipt(
  entityId: string,
  existing: EntryRow,
  event: CanonicalEvent,
): Receipt {
  if (toBase64(existing.leafHash) !== toBase64(event.leafHash)) {
    throw new LedgerError(
      "event_id_conflict",
      `event_id ${event.eventId} already used with different content`,
    );
  }
  return toReceipt(entityId, existing);
}

function requireEntity(store: LedgerStore): string {
  const entityId = store.entityId();
  if (entityId === null) throw new LedgerError("not_found", "ledger is empty");
  return entityId;
}

function toReceipt(entityId: string, entry: EntryRow): Receipt {
  return {
    entity_id: entityId,
    seq: entry.seq,
    leaf_hash: toBase64(entry.leafHash),
    received_at: entry.receivedAt,
    prev_size: entry.prevSize,
  };
}
