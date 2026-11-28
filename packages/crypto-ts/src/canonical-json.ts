import { CryptoError } from "./errors.ts";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export function canonicalJson(value: JsonValue): string {
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return canonicalNumber(value);
    case "string":
      return canonicalString(value);
    case "object":
      if (value === null) return "null";
      if (isJsonArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      return canonicalObject(value);
    default:
      throw new CryptoError(
        "invalid_json",
        `unsupported value ${String(value)}`,
      );
  }
}

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

// JCS number format is ES Number-to-String, which is exactly what JSON.stringify emits
function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new CryptoError("invalid_json", `non-finite number ${String(value)}`);
  }
  return JSON.stringify(value);
}

// JSON.stringify string escaping matches JCS once lone surrogates are ruled out
function canonicalString(value: string): string {
  if (!value.isWellFormed()) {
    throw new CryptoError("invalid_json", "string contains a lone surrogate");
  }
  return JSON.stringify(value);
}

function canonicalObject(value: { readonly [key: string]: JsonValue }): string {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new CryptoError("invalid_json", "only plain objects are allowed");
  }
  // JCS sorts keys by UTF-16 code units, which is JS string comparison, not UTF-8 byte order
  const members = Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${canonicalString(k)}:${canonicalJson(v)}`);
  return `{${members.join(",")}}`;
}
