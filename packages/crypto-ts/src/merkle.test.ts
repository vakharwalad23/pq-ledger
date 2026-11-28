import assert from "node:assert/strict";
import { test } from "node:test";
import { toHex } from "./bytes.ts";
import { type Hash32, asHash32, leafHash, sha256 } from "./hash.ts";
import {
  EMPTY_FRONTIER,
  appendLeaf,
  consistencyProof,
  frontierRoot,
  inclusionProof,
  merkleRoot,
  verifyConsistency,
  verifyInclusion,
} from "./merkle.ts";
import { fromHex, hasCode, loadVector } from "./test-support.ts";

const vectors = loadVector("merkle") as {
  leaves: readonly string[];
  roots: readonly string[];
  inclusion: readonly { index: number; size: number; proof: string[] }[];
  consistency: readonly { old: number; new: number; proof: string[] }[];
};

const hashFromHex = (hex: string): Hash32 => asHash32(fromHex(hex));
const vectorLeaves = vectors.leaves.map((d) => leafHash(fromHex(d)));
const vectorRoot = (n: number): Hash32 => hashFromHex(vectors.roots[n] ?? "");
const altered = (h: Hash32): Hash32 => sha256(h);

const PROPERTY_SIZE = 64;
const FRONTIER_SIZE = 300;
const leaves = Array.from({ length: FRONTIER_SIZE }, (_, i) =>
  leafHash(Uint8Array.of(i % 256, Math.floor(i / 256))),
);
const roots = Array.from({ length: PROPERTY_SIZE + 1 }, (_, n) =>
  merkleRoot(leaves.slice(0, n)),
);
const rootOf = (n: number): Hash32 => roots[n] ?? sha256();
const leafOf = (i: number): Hash32 => leaves[i] ?? sha256();

test("roots match rfc 6962 vectors for every prefix size", () => {
  vectors.roots.forEach((expected, n) => {
    assert.equal(toHex(merkleRoot(vectorLeaves.slice(0, n))), expected);
  });
});

test("inclusion proofs match rfc 6962 vectors and verify", () => {
  for (const { index, size, proof } of vectors.inclusion) {
    const got = inclusionProof(vectorLeaves, index, size);
    assert.deepEqual(got.map(toHex), proof, `${String(index)}/${String(size)}`);
    const leaf = vectorLeaves[index] ?? sha256();
    assert.ok(verifyInclusion(leaf, index, size, got, vectorRoot(size)));
  }
});

test("consistency proofs match rfc 6962 vectors and verify", () => {
  for (const { old, new: size, proof } of vectors.consistency) {
    const got = consistencyProof(vectorLeaves, old, size);
    assert.deepEqual(got.map(toHex), proof, `${String(old)}->${String(size)}`);
    assert.ok(
      verifyConsistency(old, size, got, vectorRoot(old), vectorRoot(size)),
    );
  }
});

test("every inclusion proof verifies and tampering fails", () => {
  for (let size = 1; size <= PROPERTY_SIZE; size++) {
    for (let index = 0; index < size; index++) {
      const proof = inclusionProof(leaves, index, size);
      const root = rootOf(size);
      const leaf = leafOf(index);
      assert.ok(verifyInclusion(leaf, index, size, proof, root));
      assert.equal(
        verifyInclusion(altered(leaf), index, size, proof, root),
        false,
      );
      assert.equal(
        verifyInclusion(leaf, index, size, proof, altered(root)),
        false,
      );
      assert.equal(
        verifyInclusion(leaf, index, size, [...proof, root], root),
        false,
      );
      if (size > 1) {
        assert.equal(
          verifyInclusion(leaf, (index + 1) % size, size, proof, root),
          false,
        );
        assert.equal(
          verifyInclusion(leaf, index, size, proof.slice(1), root),
          false,
        );
        const [head = root, ...tail] = proof;
        assert.equal(
          verifyInclusion(leaf, index, size, [altered(head), ...tail], root),
          false,
        );
      }
    }
  }
});

test("every consistency proof verifies and tampering fails", () => {
  for (let size = 0; size <= PROPERTY_SIZE; size++) {
    for (let old = 0; old <= size; old++) {
      const proof = consistencyProof(leaves, old, size);
      const [oldRoot, newRoot] = [rootOf(old), rootOf(size)];
      assert.ok(verifyConsistency(old, size, proof, oldRoot, newRoot));
      // every tree extends the empty tree, so the new root is unconstrained
      if (old === 0) continue;
      assert.equal(
        verifyConsistency(old, size, proof, oldRoot, altered(newRoot)),
        false,
      );
      if (old === size) continue;
      assert.equal(
        verifyConsistency(old, size, [...proof, newRoot], oldRoot, newRoot),
        false,
      );
      assert.equal(
        verifyConsistency(old, size, proof, altered(oldRoot), newRoot),
        false,
      );
      assert.equal(
        verifyConsistency(old, size, proof.slice(1), oldRoot, newRoot),
        false,
      );
    }
  }
});

test("verifiers reject out-of-range sizes", () => {
  const root = rootOf(4);
  const proof = inclusionProof(leaves, 1, 4);
  for (const [index, size] of [
    [4, 4],
    [-1, 4],
    [1.5, 4],
    [1, Number.MAX_SAFE_INTEGER + 1],
  ] as const) {
    assert.equal(verifyInclusion(leafOf(1), index, size, proof, root), false);
  }
  assert.equal(verifyConsistency(5, 4, [], root, root), false);
  assert.equal(verifyConsistency(0, 4, [], altered(rootOf(0)), root), false);
});

test("proof builders reject out-of-range input", () => {
  const range = hasCode("invalid_range");
  assert.throws(() => inclusionProof(leaves, 4, 4), range);
  assert.throws(() => inclusionProof(leaves.slice(0, 3), 0, 4), range);
  assert.throws(() => consistencyProof(leaves, 5, 4), range);
  assert.throws(() => consistencyProof(leaves.slice(0, 3), 1, 4), range);
});

test("frontier root equals merkle root at every size", () => {
  let frontier = EMPTY_FRONTIER;
  for (let n = 0; n <= FRONTIER_SIZE; n++) {
    assert.deepEqual(
      frontierRoot(frontier),
      merkleRoot(leaves.slice(0, n)),
      `size ${String(n)}`,
    );
    if (n < FRONTIER_SIZE) frontier = appendLeaf(frontier, leafOf(n));
  }
  assert.equal(frontier.nodes.length, 4); // 300 = 0b100101100
});

test("frontier rejects node count that does not match size", () => {
  const range = hasCode("invalid_range");
  assert.throws(() => frontierRoot({ size: 3, nodes: [leafOf(0)] }), range);
  assert.throws(() => appendLeaf({ size: 1, nodes: [] }, leafOf(0)), range);
  assert.throws(() => frontierRoot({ size: -1, nodes: [] }), range);
});
