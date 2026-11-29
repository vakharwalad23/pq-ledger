import type { InclusionProof, InitResult, Receipt } from "@pq-ledger/crypto-ts";

type FieldKind = "string" | "number" | "strings";

export interface ErrorBody {
  readonly error: string;
  readonly message?: string;
}

export function isInitResult(value: unknown): value is InitResult {
  return hasFields(value, {
    repo: "string",
    size: "number",
    head_sha: "string",
  });
}

export function isReceipt(value: unknown): value is Receipt {
  return hasFields(value, {
    entity_id: "string",
    seq: "number",
    leaf_hash: "string",
    received_at: "number",
    prev_size: "number",
  });
}

export function isReceiptList(
  value: unknown,
): value is { readonly receipts: readonly Receipt[] } {
  return (
    isObject(value) &&
    Array.isArray(value.receipts) &&
    value.receipts.every(isReceipt)
  );
}

export function isInclusionProof(value: unknown): value is InclusionProof {
  return hasFields(value, {
    entity_id: "string",
    seq: "number",
    size: "number",
    leaf_hash: "string",
    proof: "strings",
  });
}

export function isErrorBody(value: unknown): value is ErrorBody {
  return (
    isObject(value) &&
    typeof value.error === "string" &&
    (value.message === undefined || typeof value.message === "string")
  );
}

function hasFields(
  value: unknown,
  fields: Readonly<Record<string, FieldKind>>,
): boolean {
  if (!isObject(value)) return false;
  return Object.entries(fields).every(([name, kind]) => {
    const field = value[name];
    if (kind === "strings") {
      return Array.isArray(field) && field.every((s) => typeof s === "string");
    }
    return typeof field === kind;
  });
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
