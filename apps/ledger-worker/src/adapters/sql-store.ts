import { type Frontier, type Hash32, asHash32 } from "@pq-ledger/crypto-ts";
import { LedgerError } from "../core/errors.ts";
import type { EntryRow, LedgerStore, MetaKey } from "../service/ledger.ts";

// no `sealed` column: seq < meta.last_sealed_size means sealed, so entries are never updated
const SCHEMA = `
CREATE TABLE IF NOT EXISTS entries (
  seq INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  leaf_hash BLOB NOT NULL,
  payload TEXT,
  received_at INTEGER NOT NULL,
  prev_size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS frontier (
  level INTEGER PRIMARY KEY,
  hash BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS checkpoints (
  size INTEGER PRIMARY KEY,
  root BLOB NOT NULL,
  note TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const ENTITY_ID_KEY = "entity_id" as const;
const ENTRY_COLUMNS =
  "seq, event_id, leaf_hash, payload, received_at, prev_size";
const CHECKPOINT_COLUMNS = "size, root, note, commit_sha, created_at";

type CheckpointRecord = {
  size: number;
  root: ArrayBuffer;
  note: string;
  commit_sha: string;
  created_at: number;
};

type EntryRecord = {
  seq: number;
  event_id: string;
  leaf_hash: ArrayBuffer;
  payload: string | null;
  received_at: number;
  prev_size: number;
};

export function createSchema(sql: SqlStorage): void {
  sql.exec(SCHEMA);
}

export function sqlLedgerStore(storage: DurableObjectStorage): LedgerStore {
  const { sql } = storage;
  const treeSize = (): number =>
    sql
      .exec<{ size: number }>(
        "SELECT coalesce(max(seq) + 1, 0) AS size FROM entries",
      )
      .one().size;
  const findEntry = (
    column: "seq" | "event_id",
    value: string | number,
  ): EntryRow | null => {
    const [record] = sql
      .exec<EntryRecord>(
        `SELECT ${ENTRY_COLUMNS} FROM entries WHERE ${column} = ?`,
        value,
      )
      .toArray();
    return record === undefined ? null : toEntryRow(record);
  };

  const readMeta = (key: MetaKey | typeof ENTITY_ID_KEY): string | null => {
    const [record] = sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .toArray();
    return record?.value ?? null;
  };

  return {
    transaction: (fn) => storage.transactionSync(fn),
    entityId: () => readMeta(ENTITY_ID_KEY),
    setEntityId: (entityId) => {
      sql.exec(
        "INSERT INTO meta (key, value) VALUES (?, ?)",
        ENTITY_ID_KEY,
        entityId,
      );
    },
    meta: readMeta,
    setMeta: (key, value) => {
      sql.exec(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        key,
        value,
      );
    },
    deleteMeta: (key) => {
      sql.exec("DELETE FROM meta WHERE key = ?", key);
    },
    insertCheckpoint: (checkpoint) => {
      sql.exec(
        `INSERT INTO checkpoints (${CHECKPOINT_COLUMNS}) VALUES (?, ?, ?, ?, ?)`,
        checkpoint.size,
        checkpoint.root,
        checkpoint.note,
        checkpoint.commitSha,
        checkpoint.createdAt,
      );
    },
    frontier: () => ({
      size: treeSize(),
      nodes: sql
        .exec<{ hash: ArrayBuffer }>(
          "SELECT hash FROM frontier ORDER BY level DESC",
        )
        .toArray()
        .map(({ hash }) => toHash(hash)),
    }),
    appendEntry: (entry, frontier) => {
      sql.exec(
        `INSERT INTO entries (${ENTRY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
        entry.seq,
        entry.eventId,
        entry.leafHash,
        entry.payload,
        entry.receivedAt,
        entry.prevSize,
      );
      writeFrontierTop(sql, frontier);
    },
    checkpoint: (size) => {
      const [record] = (
        size === null
          ? sql.exec<CheckpointRecord>(
              `SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints ORDER BY size DESC LIMIT 1`,
            )
          : sql.exec<CheckpointRecord>(
              `SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints WHERE size = ?`,
              size,
            )
      ).toArray();
      return record === undefined
        ? null
        : {
            size: record.size,
            root: toHash(record.root),
            note: record.note,
            commitSha: record.commit_sha,
            createdAt: record.created_at,
          };
    },
    entry: (seq) => findEntry("seq", seq),
    entries: (fromSeq, toSeq) =>
      sql
        .exec<EntryRecord>(
          `SELECT ${ENTRY_COLUMNS} FROM entries WHERE seq BETWEEN ? AND ? ORDER BY seq`,
          fromSeq,
          toSeq,
        )
        .toArray()
        .map(toEntryRow),
    entryByEventId: (eventId) => findEntry("event_id", eventId),
    leafHashes: (size) =>
      sql
        .exec<{ leaf_hash: ArrayBuffer }>(
          "SELECT leaf_hash FROM entries WHERE seq < ? ORDER BY seq",
          size,
        )
        .toArray()
        .map(({ leaf_hash: hash }) => toHash(hash)),
    latestCheckpointSize: () =>
      sql
        .exec<{ size: number }>(
          "SELECT coalesce(max(size), 0) AS size FROM checkpoints",
        )
        .one().size,
    checkpointCount: () =>
      sql
        .exec<{ count: number }>("SELECT count(*) AS count FROM checkpoints")
        .one().count,
  };
}

// one leaf merged the levels below the new top node into it: drop those rows, write one
function writeFrontierTop(sql: SqlStorage, frontier: Frontier): void {
  const top = frontier.nodes.at(-1);
  if (top === undefined) {
    throw new LedgerError(
      "corrupt_state",
      "frontier has no nodes after append",
    );
  }
  const level = trailingZeros(frontier.size);
  sql.exec("DELETE FROM frontier WHERE level < ?", level);
  sql.exec("INSERT INTO frontier (level, hash) VALUES (?, ?)", level, top);
}

// division instead of bit ops: JS bitwise operators truncate to 32 bits
function trailingZeros(n: number): number {
  let zeros = 0;
  for (let m = n; m > 0 && m % 2 === 0; m /= 2) zeros += 1;
  return zeros;
}

function toEntryRow(record: EntryRecord): EntryRow {
  return {
    seq: record.seq,
    eventId: record.event_id,
    leafHash: toHash(record.leaf_hash),
    payload: record.payload,
    receivedAt: record.received_at,
    prevSize: record.prev_size,
  };
}

function toHash(buffer: ArrayBuffer): Hash32 {
  return asHash32(new Uint8Array(buffer));
}
