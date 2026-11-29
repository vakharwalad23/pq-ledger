import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { dataHash } from "@pq-ledger/crypto-ts";
import { type Fetch, LedgerClient, type LedgerEvent } from "./client.ts";
import { LedgerClientError } from "./errors.ts";

const BASE = "https://ledger.test";
const SECRET = "sdk-secret";
const RECEIPT = {
  entity_id: "e1",
  seq: 0,
  leaf_hash: "AA==",
  received_at: 1,
  prev_size: 0,
};
const EVENT: LedgerEvent = {
  event_id: "ev-1",
  type: "payment",
  ts: 1_764_400_000_000,
  data: { amount: 5, currency: "USD" },
};

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string;
}

// replies in order and records every request
function stub(replies: readonly (Response | Error)[]): {
  fetch: Fetch;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const fetch: Fetch = (url, init) => {
    sent.push({
      url,
      method: init.method ?? "",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : "",
    });
    const reply = replies[sent.length - 1];
    if (reply === undefined) throw new Error("unexpected request");
    return reply instanceof Error
      ? Promise.reject(reply)
      : Promise.resolve(reply);
  };
  return { fetch, sent };
}

function client(fetch: Fetch, payloadMode: "full" | "hash_only" = "full") {
  return new LedgerClient({
    baseUrl: `${BASE}/`,
    hmacSecret: SECRET,
    payloadMode,
    fetch,
  });
}

function errorReply(status: number, code: string): Response {
  return Response.json(
    { error: code, message: `m-${code}`, request_id: "x" },
    { status },
  );
}

async function rejection(
  promise: Promise<unknown>,
): Promise<LedgerClientError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof LedgerClientError);
    return err;
  }
  assert.fail("expected a rejection");
}

test("append signs ts, method, target and body and fills entity_id", async () => {
  const { fetch, sent } = stub([Response.json(RECEIPT)]);
  assert.deepEqual(await client(fetch).append("e1", EVENT), RECEIPT);
  const [req] = sent;
  assert.ok(req);
  assert.equal(req.url, `${BASE}/v1/entities/e1/events`);
  assert.equal(req.method, "POST");
  assert.deepEqual(JSON.parse(req.body), { ...EVENT, entity_id: "e1" });
  assert.equal(req.headers.get("Content-Type"), "application/json");
  assert.match(req.headers.get("X-Request-Id") ?? "", /^[0-9a-f-]{36}$/);
  const ts = req.headers.get("X-Ledger-Ts") ?? "";
  assert.ok(Math.abs(Number(ts) - Date.now() / 1000) < 5);
  const expected = createHmac("sha256", SECRET)
    .update(`${ts}\nPOST\n/v1/entities/e1/events\n${req.body}`)
    .digest("hex");
  assert.equal(req.headers.get("X-Ledger-Sig"), expected);
});

test("get requests sign path plus query with an empty body", async () => {
  const proof = {
    entity_id: "e1",
    seq: 3,
    size: 8,
    leaf_hash: "AA==",
    proof: ["AQ=="],
  };
  const { fetch, sent } = stub([Response.json(proof)]);
  assert.deepEqual(await client(fetch).getInclusionProof("e1", 3, 8), proof);
  const [req] = sent;
  assert.ok(req);
  assert.equal(req.url, `${BASE}/v1/entities/e1/proof/inclusion?seq=3&size=8`);
  assert.equal(req.body, "");
  assert.equal(req.headers.get("Content-Type"), null);
  const ts = req.headers.get("X-Ledger-Ts") ?? "";
  const expected = createHmac("sha256", SECRET)
    .update(`${ts}\nGET\n/v1/entities/e1/proof/inclusion?seq=3&size=8\n`)
    .digest("hex");
  assert.equal(req.headers.get("X-Ledger-Sig"), expected);
});

test("init, batch and checkpoint map to their routes", async () => {
  const init = { repo: "entity-e1", size: 0, head_sha: "a".repeat(40) };
  const note = "origin\n0\nroot\n\nsig\n";
  const { fetch, sent } = stub([
    Response.json(init),
    Response.json({ receipts: [RECEIPT, { ...RECEIPT, seq: 1 }] }),
    new Response(note, { headers: { "Content-Type": "text/plain" } }),
  ]);
  const c = client(fetch);
  assert.deepEqual(await c.init("e1", "w@example.com"), init);
  const receipts = await c.appendBatch("e1", [
    EVENT,
    { ...EVENT, event_id: "ev-2" },
  ]);
  assert.deepEqual(
    receipts.map((r) => r.seq),
    [0, 1],
  );
  assert.equal(await c.getCheckpoint("e1"), note);
  assert.deepEqual(
    sent.map((r) => `${r.method} ${r.url.slice(BASE.length)}`),
    [
      "POST /v1/entities/e1/init",
      "POST /v1/entities/e1/events:batch",
      "GET /v1/entities/e1/checkpoint",
    ],
  );
  assert.deepEqual(JSON.parse(sent[0]?.body ?? ""), {
    witness_email: "w@example.com",
  });
  const batch = JSON.parse(sent[1]?.body ?? "") as { events: LedgerEvent[] };
  assert.deepEqual(
    batch.events.map((e) => e.entity_id),
    ["e1", "e1"],
  );
});

test("hash_only sends the data hash in place of data", async () => {
  const { fetch, sent } = stub([
    Response.json(RECEIPT),
    Response.json(RECEIPT),
  ]);
  const c = client(fetch, "hash_only");
  await c.append("e1", EVENT);
  const { data, ...rest } = EVENT;
  await c.append("e1", rest);
  assert.ok(data !== undefined);
  assert.deepEqual(JSON.parse(sent[0]?.body ?? ""), {
    ...EVENT,
    entity_id: "e1",
    data: { sha256: dataHash(data) },
  });
  assert.equal("data" in JSON.parse(sent[1]?.body ?? ""), false);
});

test("429, 5xx and network errors retry with the same body and request id", async () => {
  const { fetch, sent } = stub([
    errorReply(503, "x"),
    new TypeError("connection reset"),
    Response.json(RECEIPT),
  ]);
  assert.deepEqual(await client(fetch).append("e1", EVENT), RECEIPT);
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent.map((r) => r.body)).size, 1);
  assert.equal(new Set(sent.map((r) => r.headers.get("X-Request-Id"))).size, 1);

  const limited = stub([
    errorReply(429, "rate_limited"),
    Response.json(RECEIPT),
  ]);
  assert.deepEqual(await client(limited.fetch).append("e1", EVENT), RECEIPT);
  assert.equal(limited.sent.length, 2);
});

test("retries stop after maxAttempts with the last error", async () => {
  const { fetch, sent } = stub([
    errorReply(502, "git_push_http"),
    errorReply(503, "x"),
    errorReply(500, "internal"),
  ]);
  const err = await rejection(client(fetch).append("e1", EVENT));
  assert.equal(sent.length, 3);
  assert.equal(err.code, "internal");
  assert.equal(err.status, 500);
  assert.equal(err.requestId, sent[0]?.headers.get("X-Request-Id"));

  const down = stub([
    new TypeError("a"),
    new TypeError("b"),
    new TypeError("c"),
  ]);
  const netErr = await rejection(client(down.fetch).append("e1", EVENT));
  assert.equal(netErr.code, "network_error");
  assert.equal(netErr.status, null);
  assert.ok(netErr.cause instanceof TypeError);
});

test("other 4xx fail at once with the server code and message", async () => {
  const { fetch, sent } = stub([errorReply(409, "event_id_conflict")]);
  const err = await rejection(client(fetch).append("e1", EVENT));
  assert.equal(sent.length, 1);
  assert.equal(err.code, "event_id_conflict");
  assert.equal(err.message, "m-event_id_conflict");
  assert.equal(err.status, 409);
});

test("bodies of the wrong shape are unexpected_response", async () => {
  const { fetch } = stub([
    new Response("<html>bad gateway</html>", { status: 404 }),
    Response.json({ seq: "0" }),
  ]);
  const c = client(fetch);
  const notJson = await rejection(c.append("e1", EVENT));
  assert.equal(notJson.code, "unexpected_response");
  assert.equal(notJson.status, 404);
  const wrongShape = await rejection(c.append("e1", EVENT));
  assert.equal(wrongShape.code, "unexpected_response");
});

test("invalid options are rejected", () => {
  const fetch = stub([]).fetch;
  const bad = [
    { baseUrl: "not a url", hmacSecret: SECRET, fetch },
    { baseUrl: BASE, hmacSecret: "", fetch },
    { baseUrl: BASE, hmacSecret: SECRET, maxAttempts: 0, fetch },
    { baseUrl: BASE, hmacSecret: SECRET, timeoutMs: 1.5, fetch },
  ];
  for (const options of bad) {
    assert.throws(
      () => new LedgerClient(options),
      (err) =>
        err instanceof LedgerClientError && err.code === "invalid_config",
    );
  }
});
