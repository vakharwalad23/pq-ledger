import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePositiveInt } from "./config.ts";
import { hasCode } from "./core/test-support.ts";

test("positive integer config rejects zero, signs, decimals and junk", () => {
  assert.equal(parsePositiveInt("MAX_BATCH", "500"), 500);
  for (const bad of ["", "0", "-1", "+5", "1.5", "05", "1e3", "abc"]) {
    assert.throws(
      () => parsePositiveInt("MAX_BATCH", bad),
      hasCode("invalid_config"),
      bad,
    );
  }
});
