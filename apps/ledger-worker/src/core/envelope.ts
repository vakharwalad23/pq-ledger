import { LedgerError } from "./errors.ts";
import type { LedgerEvent } from "./event.ts";

const REQUIRED_STRINGS = ["event_id", "type"] as const;
const OPTIONAL_STRINGS = ["actor", "ip", "device"] as const;
// unknown fields are rejected so new ones can be added later without changing old events' meaning
const ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  ...REQUIRED_STRINGS,
  ...OPTIONAL_STRINGS,
  "entity_id",
  "ts",
  "data",
]);

// input is parsed JSON; eventTypes empty means any type
export function checkEnvelope(
  input: unknown,
  entityId: string,
  eventTypes: ReadonlySet<string>,
): LedgerEvent {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw invalid("event must be a JSON object");
  }
  const event = input as Readonly<Record<string, unknown>>;
  const unknown = Object.keys(event).find((key) => !ALLOWED_FIELDS.has(key));
  if (unknown !== undefined) throw invalid(`unknown field ${unknown}`);
  for (const field of REQUIRED_STRINGS) {
    if (typeof event[field] !== "string" || event[field] === "") {
      throw invalid(`${field} must be a non-empty string`);
    }
  }
  for (const field of OPTIONAL_STRINGS) {
    if (field in event && typeof event[field] !== "string") {
      throw invalid(`${field} must be a string`);
    }
  }
  if (event.entity_id !== entityId) {
    throw invalid("entity_id must match the path");
  }
  if (!Number.isSafeInteger(event.ts) || (event.ts as number) < 0) {
    throw invalid("ts must be unix milliseconds");
  }
  if (eventTypes.size > 0 && !eventTypes.has(event.type as string)) {
    throw invalid("type is not in EVENT_TYPES");
  }
  return event as LedgerEvent;
}

function invalid(message: string): LedgerError {
  return new LedgerError("invalid_event", message);
}
