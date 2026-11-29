import { LedgerError } from "./core/errors.ts";
import { type WitnessSchedule, zonedFormat } from "./core/witness-schedule.ts";
import type { ExternalWitness } from "./service/cosign.ts";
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

// JSON list of { url, vkey }; empty means no external witness. Keys are imported per run, so only the shape is checked here
export function parseExternalWitnesses(
  value: string,
): readonly ExternalWitness[] {
  if (value.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (cause) {
    throw witnessConfig("is not JSON", { cause });
  }
  if (!Array.isArray(parsed)) throw witnessConfig("must be a JSON array");
  const witnesses = parsed.map(parseExternalWitness);
  const names = new Set(witnesses.map(({ name }) => name));
  if (names.size !== witnesses.length) {
    throw witnessConfig("has two witnesses with one name");
  }
  return witnesses;
}

function parseExternalWitness(entry: unknown): ExternalWitness {
  if (typeof entry !== "object" || entry === null) {
    throw witnessConfig("entries must be objects");
  }
  const { url, vkey } = entry as Readonly<Record<string, unknown>>;
  if (
    typeof url !== "string" ||
    !URL.canParse(url) ||
    !url.startsWith("https://")
  ) {
    throw witnessConfig(`url must be https, got ${String(url)}`);
  }
  const name = typeof vkey === "string" ? vkey.split("+")[0] : undefined;
  if (typeof vkey !== "string" || name === undefined || name === "") {
    throw witnessConfig("vkey must be a <name>+<id>+<key> string");
  }
  return { name, url: url.replace(/\/+$/, ""), vkey };
}

function witnessConfig(problem: string, options?: ErrorOptions): LedgerError {
  return new LedgerError(
    "invalid_config",
    `EXTERNAL_WITNESSES ${problem}`,
    options,
  );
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
