import assert from "node:assert/strict";
import { test } from "node:test";
import { ADMIN_LEDGER_ID } from "../core/entity.ts";
import type { LedgerEvent } from "../core/event.ts";
import { hasCode } from "../core/test-support.ts";
import type { RepoTokens, TokenInfo } from "./repo.ts";
import {
  DEFAULT_AUDIT_TOKEN_TTL_S,
  type TokenDeps,
  issueAuditToken,
  listAuditTokens,
  revokeAuditToken,
} from "./tokens.ts";

const ENTITY = "e1";
const ACTOR = "admin";
const REQUEST_ID = "req";
const NOW = 1_700_000_000_000;
const EXPIRES = "2026-11-30T00:00:00.000Z";

interface Harness {
  readonly deps: TokenDeps;
  readonly live: Set<string>;
  readonly opened: string[];
  readonly appended: LedgerEvent[];
  readonly inits: string[];
}

function harness(failAppend = false): Harness {
  const live = new Set<string>();
  const opened: string[] = [];
  const appended: LedgerEvent[] = [];
  const inits: string[] = [];
  const listed: TokenInfo[] = [
    tokenInfo("r1", "read"),
    tokenInfo("w1", "write"),
  ];
  let next = 0;
  const repo: RepoTokens = {
    remote: "https://git.example/entity-e1.git",
    issueRead: () => {
      next += 1;
      const id = `t${String(next)}`;
      live.add(id);
      return Promise.resolve({
        id,
        plaintext: `secret-${id}`,
        expiresAt: EXPIRES,
      });
    },
    list: () => Promise.resolve(listed),
    revoke: (id) => Promise.resolve(live.delete(id)),
    [Symbol.dispose]: () => undefined,
  };
  const deps: TokenDeps = {
    repoTokens: (name) => {
      opened.push(name);
      return Promise.resolve(repo);
    },
    adminLedger: {
      init: (entityId, email) => {
        inits.push(`${entityId} ${email}`);
        return Promise.resolve();
      },
      append: (event) => {
        if (failAppend) return Promise.reject(new Error("do down"));
        appended.push(event);
        return Promise.resolve();
      },
    },
    adminWitnessEmail: "admin@example.com",
    now: () => NOW,
  };
  return { deps, live, opened, appended, inits };
}

function tokenInfo(id: string, scope: TokenInfo["scope"]): TokenInfo {
  return { id, scope, state: "active", createdAt: EXPIRES, expiresAt: EXPIRES };
}

test("issue returns the token and records it without the plaintext", async () => {
  const h = harness();
  const token = await issueAuditToken(
    h.deps,
    ENTITY,
    DEFAULT_AUDIT_TOKEN_TTL_S,
    ACTOR,
    REQUEST_ID,
  );
  assert.deepEqual(token, {
    remote: "https://git.example/entity-e1.git",
    token: "secret-t1",
    token_id: "t1",
    expires_at: EXPIRES,
  });
  assert.deepEqual(h.opened, ["entity-e1"]);
  assert.deepEqual(h.inits, [`${ADMIN_LEDGER_ID} admin@example.com`]);
  assert.deepEqual(h.appended, [
    {
      event_id: "token_issued:t1",
      entity_id: ADMIN_LEDGER_ID,
      type: "token_issued",
      ts: NOW,
      actor: ACTOR,
      data: {
        entity_id: ENTITY,
        token_id: "t1",
        scope: "read",
        ttl: DEFAULT_AUDIT_TOKEN_TTL_S,
        expires_at: EXPIRES,
      },
    },
  ]);
  assert.ok(!JSON.stringify(h.appended).includes("secret-"));
});

test("issue revokes the token when the admin ledger record fails", async () => {
  const h = harness(true);
  await assert.rejects(
    issueAuditToken(h.deps, ENTITY, 60, ACTOR, REQUEST_ID),
    /do down/,
  );
  assert.equal(h.live.size, 0);
});

test("issue rejects ttl outside 1 s to 7 days before touching the repo", async () => {
  const h = harness();
  for (const ttl of [0, -1, 1.5, 7 * 86_400 + 1, Number.NaN]) {
    await assert.rejects(
      issueAuditToken(h.deps, ENTITY, ttl, ACTOR, REQUEST_ID),
      hasCode("invalid_request"),
    );
  }
  assert.deepEqual(h.opened, []);
});

test("list returns read tokens only", async () => {
  const h = harness();
  assert.deepEqual(await listAuditTokens(h.deps, ENTITY), [
    {
      token_id: "r1",
      state: "active",
      created_at: EXPIRES,
      expires_at: EXPIRES,
    },
  ]);
});

test("revoke records token_revoked; unknown token is not_found and unrecorded", async () => {
  const h = harness();
  const { token_id } = await issueAuditToken(
    h.deps,
    ENTITY,
    60,
    ACTOR,
    REQUEST_ID,
  );
  await revokeAuditToken(h.deps, ENTITY, token_id, ACTOR, REQUEST_ID);
  assert.equal(h.live.size, 0);
  assert.deepEqual(h.appended.at(-1), {
    event_id: `token_revoked:${token_id}`,
    entity_id: ADMIN_LEDGER_ID,
    type: "token_revoked",
    ts: NOW,
    actor: ACTOR,
    data: { entity_id: ENTITY, token_id },
  });
  await assert.rejects(
    revokeAuditToken(h.deps, ENTITY, "nope", ACTOR, REQUEST_ID),
    hasCode("not_found"),
  );
  assert.equal(h.appended.length, 2);
});
