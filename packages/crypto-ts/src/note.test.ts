import assert from "node:assert/strict";
import { test } from "node:test";
import { fromBase64, fromBase64Url, toBase64Url } from "./bytes.ts";
import { CryptoError } from "./errors.ts";
import { SIGNATURE_ALGORITHMS, verifierKey } from "./keyid.ts";
import {
  type NoteSigner,
  signNote,
  signerFromJwk,
  verifierFromVkey,
  verifyNote,
} from "./note.ts";
import { hasCode, loadVector } from "./test-support.ts";

type ErrorKind = "malformed" | "bad_signature" | "no_known_signature";

const vectors = loadVector("signed-note") as {
  ed25519: { vkey: string; skey: string; text: string; note: string };
  hybrid: { vkeys: string[]; text: string; note: string };
  invalid: readonly {
    name: string;
    keys: "ed25519" | "hybrid";
    error: ErrorKind;
    note: string;
  }[];
  jwk: {
    name: string;
    keys: readonly { jwk: Record<string, string>; vkey: string }[];
  };
};

const ERROR_CODES: Record<ErrorKind, readonly CryptoError["code"][]> = {
  malformed: ["invalid_note", "invalid_encoding"],
  bad_signature: ["invalid_signature"],
  no_known_signature: ["invalid_signature"],
};

const TEST_KEY_NAME = "example.com.ledger.test";

// skey format: PRIVATE+KEY+<name>+<hex id>+<base64(0x01 || 32-byte seed)>
async function specSigner(): Promise<NoteSigner> {
  const { skey, vkey } = vectors.ed25519;
  const seed = fromBase64(skey.split("+").slice(4).join("+")).subarray(1);
  const pub = fromBase64(vkey.split("+").slice(2).join("+")).subarray(1);
  return signerFromJwk("PeterNeumann", {
    kty: "OKP",
    crv: "Ed25519",
    d: toBase64Url(seed),
    x: toBase64Url(pub),
  });
}

async function freshKeys(): Promise<{
  signers: NoteSigner[];
  vkeys: string[];
}> {
  const keys = await Promise.all(
    SIGNATURE_ALGORITHMS.map(async ({ alg, sigType, publicField }) => {
      const pair = await crypto.subtle.generateKey(alg, true, [
        "sign",
        "verify",
      ]);
      if (!("privateKey" in pair))
        throw new Error(`${alg} returned no key pair`);
      const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const pub = (jwk as Record<string, unknown>)[publicField];
      if (typeof pub !== "string")
        throw new Error(`${alg} jwk has no ${publicField}`);
      return {
        signer: await signerFromJwk(TEST_KEY_NAME, jwk),
        vkey: await verifierKey(TEST_KEY_NAME, sigType, fromBase64Url(pub)),
      };
    }),
  );
  return { signers: keys.map((k) => k.signer), vkeys: keys.map((k) => k.vkey) };
}

test("ed25519 spec note verifies and signing reproduces it byte for byte", async () => {
  const { vkey, text, note } = vectors.ed25519;
  const verifier = await verifierFromVkey(vkey);
  const result = await verifyNote(note, [verifier]);
  assert.equal(result.text, text);
  assert.deepEqual(result.verified, [verifier]);
  assert.equal(await signNote(text, [await specSigner()]), note);
});

test("hybrid ml-dsa-65 + ed25519 vector verifies with each and both keys", async () => {
  const { vkeys, text, note } = vectors.hybrid;
  const verifiers = await Promise.all(vkeys.map(verifierFromVkey));
  const both = await verifyNote(note, verifiers);
  assert.equal(both.text, text);
  assert.deepEqual(
    both.verified.map((v) => v.algorithm),
    ["ML-DSA-65", "Ed25519"],
  );
  for (const verifier of verifiers) {
    assert.deepEqual((await verifyNote(note, [verifier])).verified, [verifier]);
  }
});

test("jwk vector signers match their vkeys and sign verifiable notes", async () => {
  const { name, keys } = vectors.jwk;
  const signers = await Promise.all(
    keys.map(({ jwk }) => signerFromJwk(name, jwk)),
  );
  const verifiers = await Promise.all(
    keys.map(({ vkey }) => verifierFromVkey(vkey)),
  );
  assert.deepEqual(
    signers.map((s) => s.keyId),
    verifiers.map((v) => v.keyId),
  );
  const note = await signNote(vectors.hybrid.text, signers);
  assert.equal((await verifyNote(note, verifiers)).verified.length, 2);
});

test("shared invalid notes are rejected", async () => {
  const sets = {
    ed25519: [await verifierFromVkey(vectors.ed25519.vkey)],
    hybrid: await Promise.all(vectors.hybrid.vkeys.map(verifierFromVkey)),
  };
  for (const { name, keys, error, note } of vectors.invalid) {
    await assert.rejects(
      verifyNote(note, sets[keys]),
      (err) =>
        err instanceof CryptoError && ERROR_CODES[error].includes(err.code),
      name,
    );
  }
});

test("fresh hybrid keys sign and verify; any text change fails", async () => {
  const { signers, vkeys } = await freshKeys();
  const verifiers = await Promise.all(vkeys.map(verifierFromVkey));
  const text =
    "example.com/ledger/v1/entity-2\n0\n47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=\n";
  const note = await signNote(text, signers);
  assert.equal((await verifyNote(note, verifiers)).verified.length, 2);
  await assert.rejects(
    verifyNote(note.replace("entity-2", "entity-3"), verifiers),
    hasCode("invalid_signature"),
  );
});

test("verifier keys with wrong id, type, name or length are rejected", async () => {
  const { vkey } = vectors.ed25519;
  const [name = "", id = "", key = ""] = vkey.split("+");
  const bad = [
    `${name}+00000000+${key}`,
    `${name}+${id}+${key.replace(/^AR/, "Ah")}`,
    `bad name+${id}+${key}`,
    `${name}+${id}`,
    `${name}+${id}+AQ==`,
  ];
  for (const candidate of bad) {
    await assert.rejects(verifierFromVkey(candidate), CryptoError, candidate);
  }
});

test("signer rejects non-jwk input and invalid names", async () => {
  const invalidKey = hasCode("invalid_key");
  await assert.rejects(signerFromJwk(TEST_KEY_NAME, null), invalidKey);
  await assert.rejects(
    signerFromJwk(TEST_KEY_NAME, { kty: "RSA" }),
    invalidKey,
  );
  await assert.rejects(
    signerFromJwk(TEST_KEY_NAME, { kty: "OKP", crv: "Ed25519" }),
    invalidKey,
  );
  await assert.rejects(
    signerFromJwk(TEST_KEY_NAME, {
      kty: "OKP",
      crv: "Ed25519",
      x: "AA",
      d: "AA",
    }),
    invalidKey,
  );
  await assert.rejects(
    signerFromJwk("a+b", { kty: "OKP", crv: "Ed25519" }),
    invalidKey,
  );
});

test("sign rejects malformed text and empty signer list", async () => {
  const signer = await specSigner();
  const invalidNote = hasCode("invalid_note");
  for (const text of ["", "no newline", "tab\there\n", "cr\r\n"]) {
    await assert.rejects(
      signNote(text, [signer]),
      invalidNote,
      JSON.stringify(text),
    );
  }
  await assert.rejects(signNote("ok\n", []), invalidNote);
});
