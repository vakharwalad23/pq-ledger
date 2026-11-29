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
import { asGitOid } from "../core/git-objects.ts";
import { type CanonicalEvent, canonicalizeEvent } from "../core/event.ts";
import type { RepoHead } from "./repo.ts";

export type PayloadMode = "full" | "hash_only";

export interface EntryRow {
  readonly seq: number;
  readonly eventId: string;
  readonly leafHash: Hash32;
  readonly payload: string | null;
  readonly receivedAt: number;
  readonly prevSize: number;
}

export type MetaKey =
  | "repo_name"
  | "head_sha"
  | "head_tree"
  | "witness_email"
  | "witness_due_at"
  | "last_witness_size"
  | "last_witness_at"
  | "pending_seal"
  | "pending_cosign"
  | "cosigned_sizes"
  | "self_check_due_at"
  | "self_check_faults"
  | "seal_fail_streak"
  | "sign_failed"
  | "witness_failed"
  | "active_alerts";

export interface CheckpointRow {
  readonly size: number;
  readonly root: Hash32;
  readonly note: string;
  readonly commitSha: string;
  readonly createdAt: number;
}

export interface LedgerStore {
  transaction<T>(fn: () => T): T;
  entityId(): string | null;
  setEntityId(entityId: string): void;
  meta(key: MetaKey): string | null;
  setMeta(key: MetaKey, value: string): void;
  deleteMeta(key: MetaKey): void;
  insertCheckpoint(checkpoint: CheckpointRow): void;
  // null: the latest checkpoint
  checkpoint(size: number | null): CheckpointRow | null;
  frontier(): Frontier;
  // frontier is the stored one plus this entry's leaf
  appendEntry(entry: EntryRow, frontier: Frontier): void;
  entry(seq: number): EntryRow | null;
  entryByEventId(eventId: string): EntryRow | null;
  // inclusive range, ordered by seq
  entries(fromSeq: number, toSeq: number): EntryRow[];
  leafHashes(size: number): Hash32[];
  latestCheckpointSize(): number;
  checkpointCount(): number;
}

export interface AppendOptions {
  readonly payloadMode: PayloadMode;
  readonly now: () => number;
}

interface AppendResult {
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
      checkEntity(entityId, event.entityId);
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

export interface LedgerStatus {
  readonly entity_id: string | null;
  readonly size: number;
  readonly sealed_size: number;
  readonly pending: number;
  readonly repo: string | null;
  readonly head_sha: string | null;
  readonly last_witness_size: number | null;
  readonly last_witness_at: number | null;
}

export function readStatus(store: LedgerStore): LedgerStatus {
  const size = store.frontier().size;
  const sealedSize = store.latestCheckpointSize();
  return {
    entity_id: store.entityId(),
    size,
    sealed_size: sealedSize,
    pending: size - sealedSize,
    repo: store.meta("repo_name"),
    head_sha: store.meta("head_sha"),
    last_witness_size: numericMeta(store, "last_witness_size"),
    last_witness_at: numericMeta(store, "last_witness_at"),
  };
}

export function numericMeta(store: LedgerStore, key: MetaKey): number | null {
  const value = store.meta(key);
  return value === null ? null : Number(value);
}

export function requireMeta(store: LedgerStore, key: MetaKey): string {
  const value = store.meta(key);
  if (value === null) {
    throw new LedgerError("corrupt_state", `meta ${key} missing after init`);
  }
  return value;
}

// HEAD as this ledger last pushed it
export function recordedHead(store: LedgerStore): RepoHead {
  return {
    commit: asGitOid(requireMeta(store, "head_sha")),
    tree: asGitOid(requireMeta(store, "head_tree")),
  };
}

export function readCheckpoint(
  store: LedgerStore,
  size: number | null,
): CheckpointRow {
  const checkpoint = store.checkpoint(size);
  if (checkpoint === null) {
    throw new LedgerError(
      "not_found",
      size === null
        ? "ledger has no checkpoint"
        : `no checkpoint at size ${String(size)}`,
    );
  }
  return checkpoint;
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
export function pinEntity(store: LedgerStore, entityId: string): string {
  const pinned = store.entityId();
  if (pinned !== null) return pinned;
  store.setEntityId(entityId);
  return entityId;
}

export function checkEntity(pinned: string, entityId: string): void {
  if (entityId !== pinned) {
    throw new LedgerError(
      "entity_mismatch",
      `request for ${entityId} sent to ledger ${pinned}`,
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
