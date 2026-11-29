import type { JsonValue } from "@pq-ledger/crypto-ts";
import { ADMIN_LEDGER_ID, repoName } from "../core/entity.ts";
import { LedgerError } from "../core/errors.ts";
import type { LedgerEvent } from "../core/event.ts";
import type { RepoTokens } from "./repo.ts";

export const DEFAULT_AUDIT_TOKEN_TTL_S = 86_400;
const MAX_AUDIT_TOKEN_TTL_S = 7 * DEFAULT_AUDIT_TOKEN_TTL_S;

type TokenEntryType = "token_issued" | "token_revoked";

export interface AdminLedger {
  init(
    entityId: string,
    witnessEmail: string,
    requestId: string,
  ): Promise<unknown>;
  append(event: LedgerEvent, requestId: string): Promise<unknown>;
}

export interface TokenDeps {
  readonly repoTokens: (repo: string) => Promise<RepoTokens>;
  readonly adminLedger: AdminLedger;
  readonly adminWitnessEmail: string;
  readonly now: () => number;
}

export interface AuditToken {
  readonly remote: string;
  readonly token: string;
  readonly token_id: string;
  readonly expires_at: string;
}

export interface AuditTokenInfo {
  readonly token_id: string;
  readonly state: "active" | "expired" | "revoked";
  readonly created_at: string;
  readonly expires_at: string;
}

export async function issueAuditToken(
  deps: TokenDeps,
  entityId: string,
  ttlSeconds: number,
  actor: string,
  requestId: string,
): Promise<AuditToken> {
  checkTtl(ttlSeconds);
  using repo = await deps.repoTokens(repoName(entityId));
  const issued = await repo.issueRead(ttlSeconds);
  try {
    await recordTokenEntry(
      deps,
      "token_issued",
      entityId,
      issued.id,
      actor,
      {
        scope: "read",
        ttl: ttlSeconds,
        expires_at: issued.expiresAt,
      },
      requestId,
    );
  } catch (err) {
    // every live token must appear in the admin ledger
    await repo.revoke(issued.id);
    throw err;
  }
  return {
    remote: repo.remote,
    token: issued.plaintext,
    token_id: issued.id,
    expires_at: issued.expiresAt,
  };
}

// write tokens are minted per push and expire in minutes; auditors only see read tokens
export async function listAuditTokens(
  deps: TokenDeps,
  entityId: string,
): Promise<AuditTokenInfo[]> {
  using repo = await deps.repoTokens(repoName(entityId));
  const tokens = await repo.list();
  return tokens
    .filter(({ scope }) => scope === "read")
    .map(({ id, state, createdAt, expiresAt }) => ({
      token_id: id,
      state,
      created_at: createdAt,
      expires_at: expiresAt,
    }));
}

// revoked before recorded: a failed record leaves a dead token, never a live one marked revoked
export async function revokeAuditToken(
  deps: TokenDeps,
  entityId: string,
  tokenId: string,
  actor: string,
  requestId: string,
): Promise<void> {
  using repo = await deps.repoTokens(repoName(entityId));
  if (!(await repo.revoke(tokenId))) {
    throw new LedgerError("not_found", `no token ${tokenId}`);
  }
  await recordTokenEntry(
    deps,
    "token_revoked",
    entityId,
    tokenId,
    actor,
    {},
    requestId,
  );
}

function checkTtl(ttlSeconds: number): void {
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds <= 0 ||
    ttlSeconds > MAX_AUDIT_TOKEN_TTL_S
  ) {
    throw new LedgerError(
      "invalid_request",
      `ttl must be 1-${String(MAX_AUDIT_TOKEN_TTL_S)} seconds`,
    );
  }
}

// ponytail: init on every record; idempotent and local once the admin repo exists
async function recordTokenEntry(
  deps: TokenDeps,
  type: TokenEntryType,
  entityId: string,
  tokenId: string,
  actor: string,
  details: Readonly<Record<string, JsonValue>>,
  requestId: string,
): Promise<void> {
  const { adminLedger } = deps;
  await adminLedger.init(ADMIN_LEDGER_ID, deps.adminWitnessEmail, requestId);
  await adminLedger.append(
    {
      event_id: `${type}:${tokenId}`,
      entity_id: ADMIN_LEDGER_ID,
      type,
      ts: deps.now(),
      actor,
      data: { entity_id: entityId, token_id: tokenId, ...details },
    },
    requestId,
  );
}
