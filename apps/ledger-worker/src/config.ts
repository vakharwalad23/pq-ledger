import { LedgerError } from "./core/errors.ts";
import type { PayloadMode } from "./service/ledger.ts";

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
