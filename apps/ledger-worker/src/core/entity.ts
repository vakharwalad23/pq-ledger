import { LedgerError } from "./errors.ts";

// Artifacts repo-name charset; append enforces it too so every ledger can get a repo
const ENTITY_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const REPO_PREFIX = "entity-";
// token audit trail; a normal ledger the public API never writes to
export const ADMIN_LEDGER_ID = "_admin";
// RFC 5321 forward-path limit
const MAX_EMAIL_LENGTH = 254;
// shape only; deliverability is the witness mailer's problem
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isEntityId(value: unknown): value is string {
  return typeof value === "string" && ENTITY_ID_PATTERN.test(value);
}

export function checkEntityId(value: unknown): string {
  if (!isEntityId(value)) {
    throw new LedgerError(
      "invalid_entity_id",
      "entity_id must be letters, digits, '.', '_' or '-'",
    );
  }
  return value;
}

export function checkWitnessEmail(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_EMAIL_LENGTH ||
    !EMAIL_PATTERN.test(value)
  ) {
    throw new LedgerError("invalid_email", "witness_email is not an address");
  }
  return value;
}

export function repoName(entityId: string): string {
  return `${REPO_PREFIX}${entityId}`;
}

// the origin names the ledger inside every checkpoint, so a note cannot be replayed for another entity
export function checkpointOrigin(prefix: string, entityId: string): string {
  return `${prefix}${entityId}`;
}
