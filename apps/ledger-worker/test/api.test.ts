import { createHmac } from "node:crypto";
import {
  type Receipt,
  asHash32,
  canonicalJson,
  dataHash,
  fromBase64,
  leafHash,
  merkleRoot,
  toBase64,
  verifyInclusion,
} from "@pq-ledger/crypto-ts";
import {
  LedgerClient,
  LedgerClientError,
  type LedgerEvent,
  type PayloadMode,
} from "@pq-ledger/sdk-ts";
import { adminSecretsStore, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { sqlLedgerStore } from "../src/adapters/sql-store.ts";
import { ADMIN_LEDGER_ID } from "../src/core/entity.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import { readStatus } from "../src/service/ledger.ts";
import type { AuditToken } from "../src/service/tokens.ts";
import { WITNESS, keys, seedKeys } from "./support.ts";

const HOST = "https://ledger.test";
const HMAC_SECRET = "test-hmac-secret";
const ADMIN_TOKEN = "test-admin-token";
// ENTITY_RATE_LIMIT simple.limit in wrangler.jsonc
const RATE_LIMIT = 100;

beforeAll(async () => {
  await seedKeys();
  await adminSecretsStore(env.API_HMAC_SECRET).create(HMAC_SECRET);
  await adminSecretsStore(env.ADMIN_TOKEN).create(ADMIN_TOKEN);
});

function backend(
  method: string,
  target: string,
  body?: unknown,
): Promise<Response> {
  const text = body === undefined ? "" : JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", HMAC_SECRET)
    .update(`${ts}\n${method}\n${target}\n${text}`)
    .digest("hex");
  return exports.default.fetch(`${HOST}${target}`, {
    method,
    headers: { "X-Ledger-Ts": ts, "X-Ledger-Sig": sig },
    ...(text === "" ? {} : { body: text }),
  });
}

function admin(
  method: string,
  target: string,
  body?: unknown,
): Promise<Response> {
  return exports.default.fetch(`${HOST}${target}`, {
    method,
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function event(entityId: string, n: number): Record<string, unknown> {
  return {
    event_id: `ev-${String(n)}`,
    type: "login",
    entity_id: entityId,
    ts: n,
  };
}

function sdkClient(payloadMode: PayloadMode): LedgerClient {
  return new LedgerClient({
    baseUrl: HOST,
    hmacSecret: HMAC_SECRET,
    payloadMode,
    fetch: (url, init) => exports.default.fetch(url, init),
  });
}

describe("public api", () => {
  it("serves the write, read and witness routes end to end", async () => {
    const id = `api-${crypto.randomUUID()}`;
    const base = `/v1/entities/${id}`;

    const init = await backend("POST", `${base}/init`, {
      witness_email: WITNESS,
    });
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({ repo: `entity-${id}`, size: 0 });

    const one = await backend("POST", `${base}/events`, event(id, 0));
    expect(one.status).toBe(200);
    expect(await one.json<Receipt>()).toMatchObject({
      entity_id: id,
      seq: 0,
      prev_size: 0,
    });

    const batch = await backend("POST", `${base}/events:batch`, {
      events: [event(id, 1), event(id, 2)],
    });
    const { receipts } = await batch.json<{ receipts: Receipt[] }>();
    expect(receipts.map(({ seq }) => seq)).toEqual([1, 2]);

    const receipt = await backend("GET", `${base}/receipts/1`);
    expect(await receipt.json()).toEqual(receipts[0]);

    const checkpoint = await backend("GET", `${base}/checkpoint?size=0`);
    expect(await checkpoint.text()).toMatch(/\n0\n/);

    const inclusion = await backend(
      "GET",
      `${base}/proof/inclusion?seq=0&size=3`,
    );
    expect(await inclusion.json()).toMatchObject({ seq: 0, size: 3 });
    const consistency = await backend(
      "GET",
      `${base}/proof/consistency?old=1&new=3`,
    );
    expect(await consistency.json()).toMatchObject({
      old_size: 1,
      new_size: 3,
    });

    const witness = await backend("PUT", `${base}/witness`, {
      email: "new@example.com",
    });
    expect(witness.status).toBe(204);

    const resend = await backend("POST", `${base}/witness:resend`);
    expect(resend.status).toBe(200);
    expect(await resend.json()).toEqual({ size: 0 });

    const status = await admin("GET", `${base}/status`);
    expect(await status.json()).toMatchObject({
      entity_id: id,
      size: 3,
      last_witness_size: 0,
    });

    const conflict = await backend("POST", `${base}/events`, {
      ...event(id, 0),
      type: "other",
    });
    expect(conflict.status).toBe(409);
  });

  it("serves the TypeScript SDK end to end", async () => {
    const id = `sdk-${crypto.randomUUID()}`;
    const client = sdkClient("full");
    const ev: LedgerEvent = {
      event_id: "sdk-0",
      type: "record_created",
      ts: 1,
      data: { record: 7 },
    };

    expect(await client.init(id, WITNESS)).toMatchObject({
      repo: `entity-${id}`,
    });
    const first = await client.append(id, ev);
    expect(await client.append(id, ev)).toEqual(first);
    const batch = await client.appendBatch(id, [
      { ...ev, event_id: "sdk-1" },
      { ...ev, event_id: "sdk-2" },
    ]);
    expect(batch.map(({ seq }) => seq)).toEqual([1, 2]);
    expect(await client.getCheckpoint(id)).toContain(`${id}\n`);

    const leaves = [first, ...batch].map(({ leaf_hash }) =>
      asHash32(fromBase64(leaf_hash)),
    );
    const proof = await client.getInclusionProof(id, 1, 3);
    expect(proof.leaf_hash).toBe(batch[0]?.leaf_hash);
    expect(
      verifyInclusion(
        asHash32(fromBase64(proof.leaf_hash)),
        1,
        3,
        proof.proof.map((h) => asHash32(fromBase64(h))),
        merkleRoot(leaves),
      ),
    ).toBe(true);

    const hashOnly = { ...ev, event_id: "sdk-3" };
    const sent = {
      ...hashOnly,
      entity_id: id,
      data: { sha256: dataHash({ record: 7 }) },
    };
    const receipt = await sdkClient("hash_only").append(id, hashOnly);
    expect(receipt.leaf_hash).toBe(
      toBase64(leafHash(new TextEncoder().encode(canonicalJson(sent)))),
    );

    const conflict = await client
      .append(id, { ...ev, type: "other" })
      .catch((err: unknown) => err);
    expect(conflict).toBeInstanceOf(LedgerClientError);
    expect(conflict).toMatchObject({ code: "event_id_conflict", status: 409 });
  });

  it("issues, lists and revokes audit tokens, recorded in the admin ledger", async () => {
    const id = `tok-${crypto.randomUUID()}`;
    const base = `/v1/entities/${id}`;

    const early = await admin("POST", `${base}/audit-token`);
    expect(early.status).toBe(404);

    await backend("POST", `${base}/init`, { witness_email: WITNESS });
    const issued = await admin("POST", `${base}/audit-token`, { ttl: 3600 });
    expect(issued.status).toBe(200);
    const token = await issued.json<AuditToken>();
    expect(token.remote).toContain(`entity-${id}`);
    expect(token.token.length).toBeGreaterThan(0);

    const listed = await admin("GET", `${base}/audit-tokens`);
    const { tokens } = await listed.json<{
      tokens: { token_id: string; state: string }[];
    }>();
    expect(tokens).toContainEqual(
      expect.objectContaining({ token_id: token.token_id, state: "active" }),
    );

    expect(
      (await admin("DELETE", `${base}/audit-tokens/${token.token_id}`)).status,
    ).toBe(204);
    expect(
      (await admin("DELETE", `${base}/audit-tokens/${token.token_id}`)).status,
    ).toBe(404);

    const recorded = await runInDurableObject(
      env.LEDGER.getByName(ADMIN_LEDGER_ID),
      (_: LedgerDO, state) => {
        const store = sqlLedgerStore(state.storage);
        const { size } = readStatus(store);
        return store.entries(0, size - 1).map(({ payload }) => payload ?? "");
      },
    );
    const mine = recorded.filter((payload) => payload.includes(token.token_id));
    expect(
      mine.map((payload) => (JSON.parse(payload) as { type: string }).type),
    ).toEqual(["token_issued", "token_revoked"]);
    expect(mine.join("")).not.toContain(token.token);

    const adminStatus = await admin(
      "GET",
      `/v1/entities/${ADMIN_LEDGER_ID}/status`,
    );
    expect(await adminStatus.json()).toMatchObject({
      repo: `entity-${ADMIN_LEDGER_ID}`,
    });
    const forged = await backend(
      "POST",
      `/v1/entities/${ADMIN_LEDGER_ID}/events`,
      event(ADMIN_LEDGER_ID, 9),
    );
    expect(forged.status).toBe(400);
  });

  it("rate limits backend requests per entity", async () => {
    const limited = `/v1/entities/rl-${crypto.randomUUID()}/receipts/0`;
    const statuses: number[] = [];
    for (let i = 0; i < RATE_LIMIT + 10; i += 1) {
      statuses.push((await backend("GET", limited)).status);
    }
    expect(statuses.slice(0, RATE_LIMIT).every((s) => s === 404)).toBe(true);
    expect(statuses.slice(RATE_LIMIT)).toContain(429);
    const other = `/v1/entities/rl-${crypto.randomUUID()}/receipts/0`;
    expect((await backend("GET", other)).status).toBe(404);
  });

  it("serves the public keys and verify page without auth", async () => {
    const keysRes = await exports.default.fetch(
      `${HOST}/.well-known/ledger-keys.json`,
    );
    expect(await keysRes.json()).toEqual(JSON.parse(keys.manifestJson));
    const verify = await exports.default.fetch(`${HOST}/verify`);
    expect(await verify.text()).toContain("ledger-verify compare");
  });
});
