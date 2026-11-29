import assert from "node:assert/strict";
import { test } from "node:test";
import { type KeyEntry, activeKey, isKeysManifest } from "./keys-manifest.ts";

function entry(alg: KeyEntry["alg"], keyId: string): KeyEntry {
  return {
    name: "example.com.ledger.k1",
    alg,
    key_id: keyId,
    vkey: `example.com.ledger.k1+${keyId}+AA==`,
    created_at: "2026-11-28T00:00:00.000Z",
    valid_from: "2026-11-28T00:00:00.000Z",
  };
}

test("manifest guard accepts v1 and rejects bad shapes", () => {
  const keys = [entry("ML-DSA-65", "00000001"), entry("Ed25519", "00000002")];
  assert.ok(isKeysManifest({ version: 1, keys }));
  assert.ok(isKeysManifest({ version: 1, keys: [] }));
  for (const bad of [
    null,
    [],
    { version: 2, keys },
    { version: 1 },
    { version: 1, keys: [{ ...keys[0], alg: "RSA" }] },
    { version: 1, keys: [{ ...keys[0], vkey: 1 }] },
  ]) {
    assert.equal(isKeysManifest(bad), false, JSON.stringify(bad));
  }
});

test("active key is the last entry per algorithm", () => {
  const manifest = {
    version: 1,
    keys: [
      entry("ML-DSA-65", "00000001"),
      entry("Ed25519", "00000002"),
      entry("ML-DSA-65", "00000003"),
    ],
  } as const;
  assert.equal(activeKey(manifest, "ML-DSA-65")?.key_id, "00000003");
  assert.equal(activeKey(manifest, "Ed25519")?.key_id, "00000002");
  assert.equal(activeKey({ version: 1, keys: [] }, "Ed25519"), undefined);
});
