import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeCheckpoint, parseCheckpoint } from "./checkpoint.ts";
import { cosignerFromVkey, verifyCosignature } from "./cosignature.ts";
import { asHash32 } from "./hash.ts";
import { verifierFromVkey, verifyNote } from "./note.ts";
import { hasCode, loadVector } from "./test-support.ts";

const vectors = loadVector("cosignature") as {
  checkpoint: string;
  cosigners: readonly { algorithm: string; vkey: string; line: string }[];
};
const logKey = (loadVector("signed-note") as { ed25519: { vkey: string } })
  .ed25519.vkey;
const EXTENSION = "vector-extension 1\n";

test("reference-signed cosignatures verify alone and together", async () => {
  const cosigners = await Promise.all(
    vectors.cosigners.map(async ({ algorithm, vkey, line }) => {
      const cosigner = await cosignerFromVkey(vkey);
      assert.equal(cosigner.algorithm, algorithm);
      await verifyNote(`${vectors.checkpoint}\n${line}`, [cosigner]);
      return cosigner;
    }),
  );
  const lines = vectors.cosigners.map(({ line }) => line).join("");
  const { verified } = await verifyNote(
    `${vectors.checkpoint}\n${lines}`,
    cosigners,
  );
  assert.equal(verified.length, cosigners.length);
});

test("Ed25519 covers extension lines, ML-DSA-44 only origin, size and root", async () => {
  const withoutExtension = vectors.checkpoint.replace(EXTENSION, "");
  const parsed = parseCheckpoint(vectors.checkpoint);
  const root = Uint8Array.from(parsed.root);
  root[0] = (root[0] ?? 0) ^ 1;
  const tamperedRoot = encodeCheckpoint({ ...parsed, root: asHash32(root) });
  for (const { algorithm, vkey, line } of vectors.cosigners) {
    const cosigner = await cosignerFromVkey(vkey);
    const dropped = verifyNote(`${withoutExtension}\n${line}`, [cosigner]);
    if (algorithm === "Ed25519-cosignature") {
      await assert.rejects(dropped, hasCode("invalid_signature"));
    } else {
      await dropped;
    }
    await assert.rejects(
      verifyNote(`${tamperedRoot}\n${line}`, [cosigner]),
      hasCode("invalid_signature"),
    );
  }
});

test("cosigner and log keys do not mix", async () => {
  for (const { vkey } of vectors.cosigners) {
    await assert.rejects(verifierFromVkey(vkey), hasCode("invalid_key"));
  }
  await assert.rejects(cosignerFromVkey(logKey), hasCode("invalid_key"));
});

test("verifyCosignature picks the cosigner's line and ignores other keys", async () => {
  const [ed25519, mldsa] = vectors.cosigners;
  if (ed25519 === undefined || mldsa === undefined) throw new Error("vector");
  const cosigner = await cosignerFromVkey(mldsa.vkey);
  const reply = ed25519.line + mldsa.line;
  assert.equal(
    await verifyCosignature(vectors.checkpoint, reply, cosigner),
    mldsa.line,
  );
  await assert.rejects(
    verifyCosignature(vectors.checkpoint, ed25519.line, cosigner),
    hasCode("invalid_signature"),
  );
  const forged = vectors.checkpoint.replace("\n42\n", "\n43\n");
  await assert.rejects(
    verifyCosignature(forged, reply, cosigner),
    hasCode("invalid_signature"),
  );
});
