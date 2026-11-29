import assert from "node:assert/strict";
import { test } from "node:test";
import type { JsonValue } from "./canonical-json.ts";
import { dataHash } from "./data-hash.ts";
import { loadVector } from "./test-support.ts";

const vectors = loadVector("sdk") as {
  data_hash: readonly { name: string; input: string; hash: string }[];
};

test("data hash matches shared vectors", () => {
  for (const { name, input, hash } of vectors.data_hash) {
    assert.equal(dataHash(JSON.parse(input) as JsonValue), hash, name);
  }
});
