import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import type { Receipt } from "@pq-ledger/crypto-ts";
import { LedgerError } from "../core/errors.ts";
import type { LedgerEvent } from "../core/event.ts";
import { type ApiDeps, type LedgerApi, handleRequest } from "./router.ts";

const HOST = "https://ledger.example";
const SECRET = "hmac-secret";
const ADMIN = "admin-secret";
const NOW = 1_800_000_000_000;
const ENTITY = "e1";
const MAX_BATCH = 2;
const KEYS = { version: 1, keys: [] };
const EVENT = { event_id: "a", type: "login", entity_id: ENTITY, ts: 1 };
const RECEIPT: Receipt = {
  entity_id: ENTITY,
  seq: 0,
  leaf_hash: "AA==",
  received_at: NOW,
  prev_size: 0,
};

interface Harness {
  readonly deps: ApiDeps;
  readonly calls: string[];
  readonly appended: LedgerEvent[];
}

function harness(options: { fail?: Error; limited?: boolean } = {}): Harness {
  const calls: string[] = [];
  const appended: LedgerEvent[] = [];
  const answer = <T>(name: string, value: T): Promise<T> => {
    calls.push(name);
    return options.fail ? Promise.reject(options.fail) : Promise.resolve(value);
  };
  const ledger: LedgerApi = {
    init: () => answer("init", { repo: "entity-e1", size: 0, head_sha: "h" }),
    append: (event) => {
      appended.push(event);
      return answer("append", RECEIPT);
    },
    appendBatch: (events) => {
      appended.push(...events);
      return answer(
        "appendBatch",
        events.map(() => RECEIPT),
      );
    },
    getReceipt: () => answer("getReceipt", RECEIPT),
    getCheckpoint: (size) => answer(`getCheckpoint ${String(size)}`, "note\n"),
    getInclusionProof: (seq, size) =>
      answer(`inclusion ${String(seq)} ${String(size)}`, {
        entity_id: ENTITY,
        seq,
        size,
        leaf_hash: "AA==",
        proof: [],
      }),
    getConsistencyProof: (oldSize, newSize) =>
      answer(`consistency ${String(oldSize)} ${String(newSize)}`, {
        entity_id: ENTITY,
        old_size: oldSize,
        new_size: newSize,
        proof: [],
      }),
    setWitnessEmail: (email) => answer(`setWitnessEmail ${email}`, undefined),
    resendWitness: () => answer("resendWitness", { size: 3 }),
    status: () =>
      answer("status", {
        entity_id: ENTITY,
        size: 0,
        sealed_size: 0,
        pending: 0,
        repo: null,
        head_sha: null,
        last_witness_size: null,
        last_witness_at: null,
      }),
  };
  const deps: ApiDeps = {
    ledger: () => ledger,
    tokens: {
      repoTokens: () =>
        Promise.resolve({
          remote: "https://git.example/entity-e1.git",
          issueRead: (ttl) =>
            Promise.resolve({
              id: `tok-${String(ttl)}`,
              plaintext: "plain",
              expiresAt: "2027-01-01T00:00:00Z",
            }),
          list: () => Promise.resolve([]),
          revoke: (id) => Promise.resolve(id === "tok-60"),
          [Symbol.dispose]: () => undefined,
        }),
      adminLedger: {
        init: () => Promise.resolve(),
        append: () => answer("adminAppend", RECEIPT),
      },
      adminWitnessEmail: "admin@example.com",
      now: () => NOW,
    },
    hmacSecret: () => Promise.resolve(SECRET),
    adminToken: () => Promise.resolve(ADMIN),
    keysJson: () => Promise.resolve(JSON.stringify(KEYS)),
    withinRateLimit: () => Promise.resolve(options.limited !== true),
    eventTypes: new Set(),
    maxBatch: MAX_BATCH,
    now: () => NOW,
  };
  return { deps, calls, appended };
}

function signedRequest(
  method: string,
  target: string,
  body = "",
  headers: Record<string, string> = {},
): Request {
  const ts = String(NOW / 1000);
  const sig = createHmac("sha256", SECRET)
    .update(`${ts}\n${method}\n${target}\n${body}`)
    .digest("hex");
  return new Request(`${HOST}${target}`, {
    method,
    headers: { "X-Ledger-Ts": ts, "X-Ledger-Sig": sig, ...headers },
    ...(body === "" ? {} : { body }),
  });
}

function adminRequest(method: string, target: string, body = ""): Request {
  return new Request(`${HOST}${target}`, {
    method,
    headers: { Authorization: `Bearer ${ADMIN}` },
    ...(body === "" ? {} : { body }),
  });
}

async function send(
  request: Request,
  h: Harness,
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const response = await handleRequest(request, () => h.deps);
  const text = await response.text();
  const isJson = response.headers.get("Content-Type")?.includes("json");
  return {
    status: response.status,
    headers: response.headers,
    body: isJson === true ? JSON.parse(text) : text,
  };
}

const events = `/v1/entities/${ENTITY}/events`;

test("signed append returns the receipt with request id and no-store", async () => {
  const h = harness();
  const res = await send(
    signedRequest("POST", events, JSON.stringify(EVENT), {
      "X-Request-Id": "req-1",
    }),
    h,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, RECEIPT);
  assert.deepEqual(h.appended, [EVENT]);
  assert.equal(res.headers.get("X-Request-Id"), "req-1");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("unsigned or tampered backend requests get 401 and never reach the ledger", async () => {
  const h = harness();
  const unsigned = new Request(`${HOST}${events}`, {
    method: "POST",
    body: JSON.stringify(EVENT),
  });
  const replayed = signedRequest("GET", `/v1/entities/${ENTITY}/status`);
  const moved = new Request(`${HOST}/v1/entities/${ENTITY}/checkpoint`, {
    headers: replayed.headers,
  });
  for (const request of [unsigned, moved]) {
    const res = await send(request, h);
    assert.equal(res.status, 401);
    assert.equal((res.body as { error: string }).error, "unauthorized");
  }
  assert.deepEqual(h.calls, []);
});

test("admin routes need the bearer token, not an hmac signature", async () => {
  const h = harness();
  const status = `/v1/entities/${ENTITY}/status`;
  assert.equal((await send(signedRequest("GET", status), h)).status, 401);
  assert.equal((await send(adminRequest("GET", status), h)).status, 200);
});

test("unknown paths are 404, wrong methods 405 with Allow", async () => {
  const h = harness();
  for (const path of [
    "/",
    "/v1/entities/",
    `/v1/entities/${ENTITY}`,
    `/v1/entities/${ENTITY}/nope`,
    `/v1/entities/${ENTITY}/constructor`,
    `/v1/entities/${ENTITY}/receipts/1/2`,
    `/v1/entities/${ENTITY}/receipts/`,
  ]) {
    assert.equal((await send(signedRequest("GET", path), h)).status, 404, path);
  }
  const res = await send(signedRequest("GET", events), h);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("Allow"), "POST");
  const verify = await send(
    new Request(`${HOST}/verify`, { method: "POST" }),
    h,
  );
  assert.equal(verify.status, 405);
});

test("bad input maps to 400 with a message", async () => {
  const h = harness();
  const cases: [Request, string][] = [
    [
      signedRequest("POST", events, JSON.stringify({ ...EVENT, x: 1 })),
      "invalid_event",
    ],
    [signedRequest("POST", events, "{"), "invalid_request"],
    [
      signedRequest("POST", "/v1/entities/bad id/events", "{}"),
      "invalid_entity_id",
    ],
    [
      signedRequest("POST", "/v1/entities/_admin/events", "{}"),
      "invalid_entity_id",
    ],
    [
      signedRequest("GET", `/v1/entities/${ENTITY}/checkpoint?size=01`),
      "invalid_request",
    ],
    [
      signedRequest("GET", `/v1/entities/${ENTITY}/receipts/x`),
      "invalid_request",
    ],
    [
      signedRequest("GET", `/v1/entities/${ENTITY}/proof/inclusion?seq=1`),
      "invalid_request",
    ],
    [
      signedRequest("PUT", `/v1/entities/${ENTITY}/witness`, "{}"),
      "invalid_request",
    ],
    [
      adminRequest("POST", `/v1/entities/${ENTITY}/audit-token`, '{"ttl":"1"}'),
      "invalid_request",
    ],
  ];
  for (const [request, code] of cases) {
    const res = await send(request, h);
    assert.equal(res.status, 400, request.url);
    const body = res.body as { error: string; message: string };
    assert.equal(body.error, code, request.url);
    assert.ok(body.message.length > 0);
  }
  assert.deepEqual(h.calls, []);
});

test("batch takes 1 to MAX_BATCH events and returns receipts", async () => {
  const h = harness();
  const batch = `/v1/entities/${ENTITY}/events:batch`;
  const ok = await send(
    signedRequest("POST", batch, JSON.stringify({ events: [EVENT, EVENT] })),
    h,
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { receipts: [RECEIPT, RECEIPT] });
  for (const list of [[], [EVENT, EVENT, EVENT]]) {
    const res = await send(
      signedRequest("POST", batch, JSON.stringify({ events: list })),
      h,
    );
    assert.equal(res.status, 400);
  }
});

test("reads pass parsed params to the ledger", async () => {
  const h = harness();
  const base = `/v1/entities/${ENTITY}`;
  const checkpoint = await send(signedRequest("GET", `${base}/checkpoint`), h);
  assert.equal(checkpoint.body, "note\n");
  assert.match(checkpoint.headers.get("Content-Type") ?? "", /^text\/plain/);
  await send(signedRequest("GET", `${base}/checkpoint?size=4`), h);
  await send(signedRequest("GET", `${base}/proof/inclusion?seq=1&size=4`), h);
  await send(signedRequest("GET", `${base}/proof/consistency?old=2&new=4`), h);
  await send(signedRequest("PUT", `${base}/witness`, '{"email":"w@x.io"}'), h);
  const resend = await send(signedRequest("POST", `${base}/witness:resend`), h);
  assert.deepEqual(resend.body, { size: 3 });
  assert.deepEqual(h.calls, [
    "getCheckpoint null",
    "getCheckpoint 4",
    "inclusion 1 4",
    "consistency 2 4",
    "setWitnessEmail w@x.io",
    "resendWitness",
  ]);
});

test("audit token defaults to 24h ttl; revoke of unknown token is 404", async () => {
  const h = harness();
  const base = `/v1/entities/${ENTITY}`;
  const issued = await send(adminRequest("POST", `${base}/audit-token`), h);
  assert.equal(issued.status, 200);
  assert.equal((issued.body as { token_id: string }).token_id, "tok-86400");
  assert.equal(issued.headers.get("Cache-Control"), "no-store");
  await send(adminRequest("POST", `${base}/audit-token`, '{"ttl":60}'), h);
  const revoked = await send(
    adminRequest("DELETE", `${base}/audit-tokens/tok-60`),
    h,
  );
  assert.equal(revoked.status, 204);
  const missing = await send(
    adminRequest("DELETE", `${base}/audit-tokens/zzz`),
    h,
  );
  assert.equal(missing.status, 404);
  const list = await send(adminRequest("GET", `${base}/audit-tokens`), h);
  assert.deepEqual(list.body, { tokens: [] });
});

test("body over 1 MiB is 413, rate limited is 429", async () => {
  const big = JSON.stringify({ ...EVENT, data: "x".repeat(1_048_576) });
  assert.equal(
    (await send(signedRequest("POST", events, big), harness())).status,
    413,
  );
  const limited = harness({ limited: true });
  const res = await send(
    signedRequest("POST", events, JSON.stringify(EVENT)),
    limited,
  );
  assert.equal(res.status, 429);
  assert.deepEqual(limited.calls, []);
});

test("ledger error codes map to status; 5xx hides the message", async () => {
  const conflict = harness({
    fail: new LedgerError("event_id_conflict", "differs"),
  });
  const res409 = await send(
    signedRequest("POST", events, JSON.stringify(EVENT)),
    conflict,
  );
  assert.equal(res409.status, 409);
  assert.equal((res409.body as { message: string }).message, "differs");
  const push = harness({
    fail: new LedgerError("git_push_http", "upstream said 500"),
  });
  const res502 = await send(
    signedRequest("POST", events, JSON.stringify(EVENT)),
    push,
  );
  assert.equal(res502.status, 502);
  assert.deepEqual(Object.keys(res502.body as object).sort(), [
    "error",
    "request_id",
  ]);
  const unknown = harness({ fail: new Error("boom") });
  const res500 = await send(
    signedRequest("POST", events, JSON.stringify(EVENT)),
    unknown,
  );
  assert.equal(res500.status, 500);
});

test("config errors from deps become a 500 json body", async () => {
  const response = await handleRequest(new Request(`${HOST}/verify`), () => {
    throw new LedgerError("invalid_config", "MAX_BATCH bad");
  });
  assert.equal(response.status, 500);
  const body = await response.json<{ error: string }>();
  assert.equal(body.error, "invalid_config");
});

test("public routes need no auth", async () => {
  const h = harness();
  const verify = await send(new Request(`${HOST}/verify`), h);
  assert.equal(verify.status, 200);
  assert.match(
    verify.body as string,
    /https:\/\/ledger\.example\/\.well-known\/ledger-keys\.json/,
  );
  assert.match(verify.headers.get("Cache-Control") ?? "", /^public/);
  const keys = await send(
    new Request(`${HOST}/.well-known/ledger-keys.json`),
    h,
  );
  assert.deepEqual(keys.body, KEYS);
});

test("malformed X-Request-Id is replaced", async () => {
  const res = await send(
    new Request(`${HOST}/verify`, { headers: { "X-Request-Id": "bad id\n" } }),
    harness(),
  );
  assert.match(res.headers.get("X-Request-Id") ?? "", /^[0-9a-f-]{36}$/);
});
