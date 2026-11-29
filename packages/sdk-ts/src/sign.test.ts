import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { signRequest } from "./sign.ts";

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../testdata/vectors/sdk.json", import.meta.url),
    "utf8",
  ),
) as {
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

test("signature matches shared vectors", async () => {
  assert.ok(vectors.request_sig.length > 0);
  for (const c of vectors.request_sig) {
    const sig = await signRequest(c.secret, c.ts, c.method, c.target, c.body);
    assert.equal(sig, c.sig, c.name);
  }
});
