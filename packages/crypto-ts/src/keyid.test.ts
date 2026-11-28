import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SIG_TYPE_ED25519,
  isValidKeyName,
  keyId,
  verifierKey,
} from "./keyid.ts";
import { toHex } from "./bytes.ts";

// vector from the C2SP signed-note spec text
const SPEC_VKEY =
  "example.com/foo+530d903a+AekyeRrm56hApGFkyQR4ZCbV54Id2LKaANYcrnKv3U2k";

test("ed25519 key id and vkey match the C2SP signed-note vector", async () => {
  const [name = "", , b64 = ""] = SPEC_VKEY.split("+");
  const typed = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  assert.deepEqual(typed.subarray(0, 1), SIG_TYPE_ED25519);
  const pub = typed.subarray(1);

  assert.equal(toHex(await keyId(name, SIG_TYPE_ED25519, pub)), "530d903a");
  assert.equal(await verifierKey(name, SIG_TYPE_ED25519, pub), SPEC_VKEY);
});

test("key names reject empty, spaces and plus", () => {
  assert.ok(isValidKeyName("example.com.ledger.k1"));
  for (const bad of ["", "a b", "a+b", "a\tb", "a\u00a0b"]) {
    assert.equal(isValidKeyName(bad), false, JSON.stringify(bad));
  }
});
