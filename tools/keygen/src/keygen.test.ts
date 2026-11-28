import assert from "node:assert/strict";
import type { webcrypto } from "node:crypto";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  SIG_TYPE_ED25519,
  SIG_TYPE_MLDSA65,
  keyId,
  toHex,
} from "@pq-ledger/crypto-ts";
import {
  KeygenError,
  generateKeys,
  isKeysManifest,
  type KeyEntry,
  type RotationManifest,
} from "./keygen.ts";
import { runKeygen } from "./main.ts";

const NAME = "example.com.ledger.k1";
const NOW = new Date("2026-11-28T00:00:00Z");
const MESSAGE = new TextEncoder().encode("checkpoint body\n");
const OWNER_ONLY = 0o600;
const PERMISSION_BITS = 0o777;

function publicKeyFromVkey(entry: KeyEntry): {
  sigType: Uint8Array;
  publicKey: Uint8Array;
} {
  const sigType = entry.alg === "Ed25519" ? SIG_TYPE_ED25519 : SIG_TYPE_MLDSA65;
  // base64 may itself contain '+', so only the first two '+' are separators
  const [, , ...encoded] = entry.vkey.split("+");
  const typed = Buffer.from(encoded.join("+"), "base64");
  assert.deepEqual(typed.subarray(0, sigType.length), Buffer.from(sigType));
  return { sigType, publicKey: typed.subarray(sigType.length) };
}

function publicJwk(
  entry: KeyEntry,
  publicKey: Uint8Array,
): webcrypto.JsonWebKey {
  const encoded = Buffer.from(publicKey).toString("base64url");
  const jwk =
    entry.alg === "Ed25519"
      ? { kty: "OKP", crv: "Ed25519", x: encoded }
      : { kty: "AKP", alg: "ML-DSA-65", pub: encoded };
  return jwk;
}

async function expectKeygenError(
  run: Promise<void>,
  code: KeygenError["code"],
): Promise<void> {
  await assert.rejects(
    run,
    (err) => err instanceof KeygenError && err.code === code,
  );
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

test("exported private jwk signs and vkey public key verifies", async () => {
  const keys = await generateKeys(NAME, NOW, NOW);
  assert.deepEqual(
    keys.map((k) => k.entry.alg),
    ["ML-DSA-65", "Ed25519"],
  );

  for (const { entry, privateJwk } of keys) {
    const { sigType, publicKey } = publicKeyFromVkey(entry);
    assert.equal(entry.key_id, toHex(await keyId(NAME, sigType, publicKey)));
    assert.equal(entry.vkey.split("+")[1], entry.key_id);

    const algorithm = { name: entry.alg };
    const signer = await crypto.subtle.importKey(
      "jwk",
      privateJwk,
      algorithm,
      false,
      ["sign"],
    );
    const verifier = await crypto.subtle.importKey(
      "jwk",
      publicJwk(entry, publicKey),
      algorithm,
      false,
      ["verify"],
    );
    const signature = await crypto.subtle.sign(algorithm, signer, MESSAGE);
    assert.ok(
      await crypto.subtle.verify(algorithm, verifier, signature, MESSAGE),
      entry.alg,
    );
  }
});

test("cli writes keys, refuses reuse of out dir, and rotates", async () => {
  const root = await mkdtemp(join(tmpdir(), "keygen-"));
  const first = join(root, "k1");
  await runKeygen(["--name", NAME, "--out", first], NOW);

  const manifest = await readJson(join(first, "keys", "keys.json"));
  assert.ok(isKeysManifest(manifest));
  assert.equal(manifest.keys.length, 2);
  for (const file of ["mldsa65", "ed25519"]) {
    const mode = (await stat(join(first, `private-${file}.jwk`))).mode;
    assert.equal(mode & PERMISSION_BITS, OWNER_ONLY);
    const vkey = await readFile(
      join(first, "keys", `ledger-${file}.pub`),
      "utf8",
    );
    assert.ok(manifest.keys.some((k) => `${k.vkey}\n` === vkey));
  }

  await expectKeygenError(
    runKeygen(["--name", NAME, "--out", first], NOW),
    "out_exists",
  );

  const second = join(root, "k2");
  await runKeygen(
    [
      "--name",
      "example.com.ledger.k2",
      "--out",
      second,
      "--rotate",
      join(first, "keys", "keys.json"),
    ],
    NOW,
  );
  const rotated = await readJson(join(second, "keys", "keys.json"));
  assert.ok(isKeysManifest(rotated));
  assert.deepEqual(rotated.keys.slice(0, 2), manifest.keys);
  const rotation = (await readJson(
    join(second, "rotation.json"),
  )) as RotationManifest;
  assert.deepEqual(
    rotation.changes.map((c) => [c.alg, c.from_key_id, c.to_key_id]),
    rotated.keys
      .slice(2)
      .map((k, i) => [k.alg, manifest.keys[i]?.key_id, k.key_id]),
  );
});

test("cli rejects bad args before writing anything", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "keygen-")), "out");
  await expectKeygenError(runKeygen(["--out", out], NOW), "invalid_args");
  await expectKeygenError(
    runKeygen(["--name", "bad+name", "--out", out], NOW),
    "invalid_args",
  );
  await expectKeygenError(
    runKeygen(["--name", NAME, "--valid-from", "never", "--out", out], NOW),
    "invalid_args",
  );
  await assert.rejects(stat(out));
});
