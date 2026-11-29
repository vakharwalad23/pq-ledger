import {
  type Hash32,
  type JsonValue,
  canonicalJson,
  leafHash,
} from "@pq-ledger/crypto-ts";
import { isEntityId } from "./entity.ts";
import { LedgerError } from "./errors.ts";

export interface LedgerEvent {
  readonly event_id: string;
  readonly entity_id: string;
  readonly [key: string]: JsonValue;
}

export interface CanonicalEvent {
  readonly eventId: string;
  readonly entityId: string;
  readonly json: string;
  readonly leafHash: Hash32;
}

const encoder = new TextEncoder();

// the leaf commits to the event alone, so hash_only apps can recompute it from their own copy
export function canonicalizeEvent(input: unknown): CanonicalEvent {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new LedgerError("invalid_event", "event must be a JSON object");
  }
  const { event_id: eventId, entity_id: entityId } = input as Readonly<
    Record<string, unknown>
  >;
  if (!isNonEmptyString(eventId)) {
    throw new LedgerError(
      "invalid_event",
      "event_id must be a non-empty string",
    );
  }
  if (!isEntityId(entityId)) {
    throw new LedgerError(
      "invalid_event",
      "entity_id must be letters, digits, '.', '_' or '-'",
    );
  }
  const json = toCanonicalJson(input as JsonValue);
  return { eventId, entityId, json, leafHash: leafHash(encoder.encode(json)) };
}

function toCanonicalJson(value: JsonValue): string {
  try {
    return canonicalJson(value);
  } catch (cause) {
    throw new LedgerError("invalid_event", "event is not valid JSON", {
      cause,
    });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
