import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEntityId, checkWitnessEmail, repoName } from "./entity.ts";
import { hasCode } from "./test-support.ts";

test("entity ids use the repo-name charset", () => {
  for (const ok of ["acct_42", "a.b-c", crypto.randomUUID()]) {
    assert.equal(checkEntityId(ok), ok);
  }
  for (const bad of ["", "a b", "a/b", "a:b", 42, null]) {
    assert.throws(() => checkEntityId(bad), hasCode("invalid_entity_id"));
  }
  assert.equal(repoName("acct_42"), "entity-acct_42");
});

test("witness email needs one @ and a dotted domain", () => {
  assert.equal(checkWitnessEmail("w@example.com"), "w@example.com");
  const tooLong = `${"a".repeat(250)}@b.co`;
  for (const bad of ["", "w@example", "a b@c.d", "a@@c.d", tooLong, 7]) {
    assert.throws(() => checkWitnessEmail(bad), hasCode("invalid_email"));
  }
});
