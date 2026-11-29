import assert from "node:assert/strict";
import { test } from "node:test";
import { checkpointPath, initialRepoFiles } from "./repo-files.ts";
import { hasCode, vectorTestKeys } from "./test-support.ts";

const keys = vectorTestKeys();
const decoder = new TextDecoder();
const NOTE = "example.com/ledger/v1/acct_42\n0\nroot\n\n- sig\n";

function filesOf(manifest = keys.manifest): Map<string, string> {
  const files = initialRepoFiles({
    entityId: "acct_42",
    origin: "example.com/ledger/v1/acct_42",
    manifest,
    checkpoint: NOTE,
  });
  return new Map(files.map((f) => [f.path, decoder.decode(f.content)]));
}

test("initial repo holds readme, keys and checkpoint 0 as latest", () => {
  const files = filesOf();
  assert.deepEqual([...files.keys()].sort(), [
    "README.md",
    "checkpoints/0",
    "checkpoints/latest",
    "keys/keys.json",
    "keys/ledger-ed25519.pub",
    "keys/ledger-mldsa65.pub",
  ]);
  assert.equal(files.get(checkpointPath(0)), NOTE);
  assert.equal(files.get("checkpoints/latest"), NOTE);
  assert.deepEqual(
    JSON.parse(files.get("keys/keys.json") ?? ""),
    keys.manifest,
  );
  const readme = files.get("README.md") ?? "";
  assert.match(readme, /acct_42/);
  assert.match(readme, /example\.com\/ledger\/v1\/acct_42/);
  assert.doesNotMatch(readme, /[^\x00-\x7f]/);
});

test("pub files hold the last key per algorithm", () => {
  const [mldsa, ed25519] = keys.manifest.keys;
  assert.ok(mldsa && ed25519);
  const next = { ...ed25519, key_id: "00000000", vkey: "next+00000000+AQ==" };
  const files = filesOf({ version: 1, keys: [mldsa, ed25519, next] });
  assert.equal(files.get("keys/ledger-mldsa65.pub"), `${mldsa.vkey}\n`);
  assert.equal(files.get("keys/ledger-ed25519.pub"), `${next.vkey}\n`);
});

test("manifest without a key per algorithm is invalid_config", () => {
  const [mldsa] = keys.manifest.keys;
  assert.ok(mldsa);
  assert.throws(
    () => filesOf({ version: 1, keys: [mldsa] }),
    hasCode("invalid_config"),
  );
});
