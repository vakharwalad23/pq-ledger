import { LedgerError } from "./core/errors.ts";
import { type WitnessSchedule, zonedFormat } from "./core/witness-schedule.ts";
import type { PayloadMode } from "./service/ledger.ts";

const HOUR_PATTERN = /^(?:[01]?[0-9]|2[0-3])$/;

export function parsePayloadMode(value: string): PayloadMode {
  if (value === "full" || value === "hash_only") return value;
  throw new LedgerError(
    "invalid_config",
    `PAYLOAD_MODE must be full or hash_only, got ${value}`,
  );
}

export function parsePositiveInt(name: string, value: string): number {
  const parsed = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new LedgerError(
      "invalid_config",
      `${name} must be a positive integer, got ${value}`,
    );
  }
  return parsed;
}

export function parseWitnessSchedule(
  hour: string,
  timeZone: string,
): WitnessSchedule {
  if (!HOUR_PATTERN.test(hour)) {
    throw new LedgerError(
      "invalid_config",
      `WITNESS_EMAIL_HOUR must be 0-23, got ${hour}`,
    );
  }
  try {
    zonedFormat(timeZone);
  } catch (cause) {
    throw new LedgerError(
      "invalid_config",
      `WITNESS_TZ must be an IANA time zone, got ${timeZone}`,
      { cause },
    );
  }
  return { hour: Number(hour), timeZone };
}

// comma-separated allowlist; empty means any event type
export function parseEventTypes(value: string): ReadonlySet<string> {
  return new Set(
    value
      .split(",")
      .map((type) => type.trim())
      .filter((type) => type !== ""),
  );
}
