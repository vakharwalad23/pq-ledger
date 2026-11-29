import assert from "node:assert/strict";
import { test } from "node:test";
import { signNote, verifyNote } from "@pq-ledger/crypto-ts";
import { parseSigningKeys } from "./signing-keys.ts";
import { hasCode, vectorTestKeys } from "./test-support.ts";

const keys = vectorTestKeys();

test("active manifest keys load and verify their own signatures", async () => {
  const loaded = await parseSigningKeys(
    keys.keyName,
    keys.manifestJson,
    keys.privateJwks,
  );
  const note = await signNote("example.com/log\n0\nAAAA\n", loaded.signers);
  const { verified } = await verifyNote(note, loaded.verifiers);
  assert.equal(verified.length, 2);
});

test("signers that are not the active manifest keys are rejected", async () => {
  const [mldsa, ed25519] = keys.manifest.keys;
  assert.ok(mldsa && ed25519);
  const rotated = JSON.stringify({
    ...keys.manifest,
    keys: [...keys.manifest.keys, { ...ed25519, key_id: "00000000" }],
  });
  await assert.rejects(
    parseSigningKeys(keys.keyName, rotated, keys.privateJwks),
    hasCode("key_mismatch"),
  );
  await assert.rejects(
    parseSigningKeys("other.ledger.k1", keys.manifestJson, keys.privateJwks),
    hasCode("key_mismatch"),
  );
});

test("bad key config is invalid_config", async () => {
  const [first = ""] = keys.privateJwks;
  for (const [manifest, jwks] of [
    ["{", keys.privateJwks],
    [JSON.stringify({ version: 2, keys: [] }), keys.privateJwks],
    [keys.manifestJson, [first]],
    [keys.manifestJson, [first, first]],
    [keys.manifestJson, ["not json", first]],
  ] as const) {
    await assert.rejects(
      parseSigningKeys(keys.keyName, manifest, jwks),
      hasCode("invalid_config"),
    );
  }
});
