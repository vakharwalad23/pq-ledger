import assert from "node:assert/strict";
import { test } from "node:test";
import { fromBase64, toBase64 } from "./bytes.ts";
import {
  type Checkpoint,
  encodeCheckpoint,
  parseCheckpoint,
} from "./checkpoint.ts";
import { CryptoError } from "./errors.ts";
import { asHash32, sha256 } from "./hash.ts";
import { loadVector } from "./test-support.ts";

const vectors = loadVector("checkpoint") as {
  valid: readonly {
    name: string;
    origin: string;
    size: number;
    root: string;
    extensions: string[];
    text: string;
  }[];
  invalid: readonly { name: string; text: string }[];
};

const isCryptoError = (err: unknown): boolean => err instanceof CryptoError;

const base: Checkpoint = {
  origin: "example.com/ledger/v1/entity-1",
  size: 1,
  root: sha256(),
  extensions: [],
};

test("checkpoints parse and encode byte-exact against shared vectors", () => {
  for (const { name, origin, size, root, extensions, text } of vectors.valid) {
    const parsed = parseCheckpoint(text);
    assert.deepEqual(
      { ...parsed, root: toBase64(parsed.root) },
      { origin, size, root, extensions },
      name,
    );
    const checkpoint = {
      origin,
      size,
      root: asHash32(fromBase64(root)),
      extensions,
    };
    assert.equal(encodeCheckpoint(checkpoint), text, name);
  }
});

test("checkpoint parser rejects shared invalid vectors", () => {
  for (const { name, text } of vectors.invalid) {
    assert.throws(() => parseCheckpoint(text), isCryptoError, name);
  }
});

test("checkpoint parser rejects sizes beyond 2^53", () => {
  const text = encodeCheckpoint(base).replace("\n1\n", "\n9007199254740993\n");
  assert.throws(() => parseCheckpoint(text), isCryptoError);
});

test("checkpoint encoder rejects fields that would not round-trip", () => {
  const bad: Checkpoint[] = [
    { ...base, origin: "" },
    { ...base, origin: "a\nb" },
    { ...base, size: -1 },
    { ...base, size: 1.5 },
    { ...base, extensions: [""] },
    { ...base, extensions: ["two\nlines"] },
    { ...base, root: sha256().subarray(1) as Checkpoint["root"] },
  ];
  for (const checkpoint of bad) {
    assert.throws(() => encodeCheckpoint(checkpoint), isCryptoError);
  }
});
