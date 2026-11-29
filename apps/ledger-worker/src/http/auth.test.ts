import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { hasCode, loadVector } from "../core/test-support.ts";
import {
  SIG_HEADER,
  type SignedRequest,
  TS_HEADER,
  checkAdminToken,
  checkHmac,
} from "./auth.ts";

const SECRET = "hmac-secret";
const NOW_S = 1_800_000_000;
const NOW_MS = NOW_S * 1000;
const TARGET = "/v1/entities/e1/events";
const BODY = new TextEncoder().encode('{"event_id":"a"}');

// independent of auth.ts: the signing rule as an SDK would implement it
function signed(
  ts: number,
  overrides: Partial<SignedRequest> = {},
  secret = SECRET,
): SignedRequest {
  const sig = createHmac("sha256", secret)
    .update(`${String(ts)}\nPOST\n${TARGET}\n`)
    .update(BODY)
    .digest("hex");
  return {
    method: "POST",
    target: TARGET,
    body: BODY,
    headers: new Headers({ [TS_HEADER]: String(ts), [SIG_HEADER]: sig }),
    ...overrides,
  };
}

test("hmac accepts a fresh signature over ts, method, target and body", () => {
  assert.equal(checkHmac(SECRET, signed(NOW_S), NOW_MS), null);
  assert.equal(checkHmac(SECRET, signed(NOW_S - 300), NOW_MS), null);
  assert.equal(checkHmac(SECRET, signed(NOW_S + 300), NOW_MS), null);
});

test("hmac accepts the shared sdk request signature vectors", () => {
  const { request_sig: cases } = loadVector("sdk") as {
    request_sig: readonly {
      name: string;
      secret: string;
      ts: string;
      method: string;
      target: string;
      body: string;
      sig: string;
    }[];
  };
  assert.ok(cases.length > 0);
  for (const c of cases) {
    const request: SignedRequest = {
      method: c.method,
      target: c.target,
      body: new TextEncoder().encode(c.body),
      headers: new Headers({ [TS_HEADER]: c.ts, [SIG_HEADER]: c.sig }),
    };
    assert.equal(
      checkHmac(c.secret, request, Number(c.ts) * 1000),
      null,
      c.name,
    );
  }
});

test("hmac rejects skew beyond 300 s either way", () => {
  assert.equal(checkHmac(SECRET, signed(NOW_S - 301), NOW_MS), "clock_skew");
  assert.equal(checkHmac(SECRET, signed(NOW_S + 301), NOW_MS), "clock_skew");
});

test("hmac rejects any signed part changed", () => {
  const cases: Partial<SignedRequest>[] = [
    { method: "PUT" },
    { target: "/v1/entities/e2/events" },
    { target: `${TARGET}?x=1` },
    { body: new TextEncoder().encode('{"event_id":"b"}') },
  ];
  for (const overrides of cases) {
    assert.equal(
      checkHmac(SECRET, signed(NOW_S, overrides), NOW_MS),
      "bad_signature",
    );
  }
  assert.equal(
    checkHmac(SECRET, signed(NOW_S, {}, "other"), NOW_MS),
    "bad_signature",
  );
});

test("hmac rejects missing or malformed headers", () => {
  const good = signed(NOW_S);
  const without = (name: string): SignedRequest => {
    const headers = new Headers(good.headers);
    headers.delete(name);
    return { ...good, headers };
  };
  const withHeader = (name: string, value: string): SignedRequest => {
    const headers = new Headers(good.headers);
    headers.set(name, value);
    return { ...good, headers };
  };
  assert.equal(
    checkHmac(SECRET, without(TS_HEADER), NOW_MS),
    "missing_signature",
  );
  assert.equal(
    checkHmac(SECRET, without(SIG_HEADER), NOW_MS),
    "missing_signature",
  );
  assert.equal(
    checkHmac(SECRET, withHeader(TS_HEADER, "1.8e9"), NOW_MS),
    "bad_timestamp",
  );
  const upper = good.headers.get(SIG_HEADER)?.toUpperCase() ?? "";
  assert.equal(
    checkHmac(SECRET, withHeader(SIG_HEADER, upper), NOW_MS),
    "bad_signature",
  );
  assert.equal(
    checkHmac(SECRET, withHeader(SIG_HEADER, "ab"), NOW_MS),
    "bad_signature",
  );
});

test("admin token needs the exact bearer value", () => {
  assert.equal(checkAdminToken("tok", "Bearer tok"), null);
  for (const header of [null, "tok", "bearer tok", "Bearer tok2", "Bearer "]) {
    assert.equal(checkAdminToken("tok", header), "bad_admin_token");
  }
});

test("empty secrets fail closed", () => {
  assert.throws(
    () => checkHmac("", signed(NOW_S, {}, ""), NOW_MS),
    hasCode("invalid_config"),
  );
  assert.throws(
    () => checkAdminToken("", "Bearer "),
    hasCode("invalid_config"),
  );
});
