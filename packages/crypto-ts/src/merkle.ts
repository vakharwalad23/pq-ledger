import { equalBytes } from "./bytes.ts";
import { CryptoError } from "./errors.ts";
import { type Hash32, nodeHash, sha256 } from "./hash.ts";

export function merkleRoot(leaves: readonly Hash32[]): Hash32 {
  return leaves.length === 0 ? sha256() : subtreeHash(leaves, 0, leaves.length);
}

// ponytail: rehashes O(size) leaves per proof; store perfect-subtree hashes in LedgerDO if proofs get hot
export function inclusionProof(
  leaves: readonly Hash32[],
  index: number,
  size: number,
): Hash32[] {
  checkTreeSize(size, leaves.length);
  if (!isCount(index) || index >= size) {
    throw new CryptoError(
      "invalid_range",
      `index ${String(index)} not in tree of size ${String(size)}`,
    );
  }
  return inclusionPath(leaves, index, 0, size);
}

export function consistencyProof(
  leaves: readonly Hash32[],
  oldSize: number,
  newSize: number,
): Hash32[] {
  checkTreeSize(newSize, leaves.length);
  if (!isCount(oldSize) || oldSize > newSize) {
    throw new CryptoError(
      "invalid_range",
      `old size ${String(oldSize)} not in 0..${String(newSize)}`,
    );
  }
  if (oldSize === 0 || oldSize === newSize) return [];
  return subproof(leaves, oldSize, 0, newSize, true);
}

// RFC 9162 section 2.1.3.2
export function verifyInclusion(
  leaf: Hash32,
  index: number,
  size: number,
  proof: readonly Hash32[],
  root: Hash32,
): boolean {
  if (!isCount(size) || !isCount(index) || index >= size) return false;
  let fn = index;
  let sn = size - 1;
  let r = leaf;
  for (const p of proof) {
    if (sn === 0) return false;
    if (isOdd(fn) || fn === sn) {
      r = nodeHash(p, r);
      while (!isOdd(fn) && fn !== 0) {
        fn = half(fn);
        sn = half(sn);
      }
    } else {
      r = nodeHash(r, p);
    }
    fn = half(fn);
    sn = half(sn);
  }
  return sn === 0 && equalBytes(r, root);
}

// RFC 9162 section 2.1.4.2, plus the trivial cases it excludes (old size 0 or equal sizes)
export function verifyConsistency(
  oldSize: number,
  newSize: number,
  proof: readonly Hash32[],
  oldRoot: Hash32,
  newRoot: Hash32,
): boolean {
  if (!isCount(oldSize) || !isCount(newSize) || oldSize > newSize) return false;
  if (oldSize === newSize) {
    return proof.length === 0 && equalBytes(oldRoot, newRoot);
  }
  if (oldSize === 0) return proof.length === 0 && equalBytes(oldRoot, sha256());
  if (proof.length === 0) return false;
  const [first, ...rest] = isPowerOfTwo(oldSize) ? [oldRoot, ...proof] : proof;
  if (first === undefined) return false;
  let fn = oldSize - 1;
  let sn = newSize - 1;
  while (isOdd(fn)) {
    fn = half(fn);
    sn = half(sn);
  }
  let fr = first;
  let sr = first;
  for (const c of rest) {
    if (sn === 0) return false;
    if (isOdd(fn) || fn === sn) {
      fr = nodeHash(c, fr);
      sr = nodeHash(c, sr);
      while (!isOdd(fn) && fn !== 0) {
        fn = half(fn);
        sn = half(sn);
      }
    } else {
      sr = nodeHash(sr, c);
    }
    fn = half(fn);
    sn = half(sn);
  }
  return sn === 0 && equalBytes(fr, oldRoot) && equalBytes(sr, newRoot);
}

function subtreeHash(
  leaves: readonly Hash32[],
  lo: number,
  hi: number,
): Hash32 {
  if (hi - lo === 1) return leafAt(leaves, lo);
  const mid = lo + splitPoint(hi - lo);
  return nodeHash(subtreeHash(leaves, lo, mid), subtreeHash(leaves, mid, hi));
}

function inclusionPath(
  leaves: readonly Hash32[],
  index: number,
  lo: number,
  hi: number,
): Hash32[] {
  if (hi - lo === 1) return [];
  const mid = lo + splitPoint(hi - lo);
  return index < mid
    ? [...inclusionPath(leaves, index, lo, mid), subtreeHash(leaves, mid, hi)]
    : [...inclusionPath(leaves, index, mid, hi), subtreeHash(leaves, lo, mid)];
}

// RFC 9162 SUBPROOF with absolute offsets; oldEnd is the old tree size
function subproof(
  leaves: readonly Hash32[],
  oldEnd: number,
  lo: number,
  hi: number,
  isWholeOldTree: boolean,
): Hash32[] {
  if (oldEnd === hi) return isWholeOldTree ? [] : [subtreeHash(leaves, lo, hi)];
  const mid = lo + splitPoint(hi - lo);
  return oldEnd <= mid
    ? [
        ...subproof(leaves, oldEnd, lo, mid, isWholeOldTree),
        subtreeHash(leaves, mid, hi),
      ]
    : [
        ...subproof(leaves, oldEnd, mid, hi, false),
        subtreeHash(leaves, lo, mid),
      ];
}

// largest power of two strictly below n (n >= 2), the RFC 9162 split point k
function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function leafAt(leaves: readonly Hash32[], index: number): Hash32 {
  const leaf = leaves[index];
  if (leaf === undefined) {
    throw new CryptoError("invalid_range", `missing leaf ${String(index)}`);
  }
  return leaf;
}

function checkTreeSize(size: number, available: number): void {
  if (!isCount(size) || size > available) {
    throw new CryptoError(
      "invalid_range",
      `tree size ${String(size)} not in 0..${String(available)}`,
    );
  }
}

// division instead of bit ops: JS bitwise operators truncate to 32 bits
function isOdd(n: number): boolean {
  return n % 2 === 1;
}

function half(n: number): number {
  return Math.floor(n / 2);
}

function isPowerOfTwo(n: number): boolean {
  let m = n;
  while (m > 1 && m % 2 === 0) m /= 2;
  return m === 1;
}

function isCount(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

// compact range [0, size): one perfect-subtree root per set bit of size, largest subtree first
export interface Frontier {
  readonly size: number;
  readonly nodes: readonly Hash32[];
}

export const EMPTY_FRONTIER: Frontier = { size: 0, nodes: [] };

export function appendLeaf(frontier: Frontier, leaf: Hash32): Frontier {
  checkFrontier(frontier);
  const nodes = [...frontier.nodes];
  let carry = leaf;
  for (let s = frontier.size; isOdd(s); s = half(s)) {
    const left = nodes.pop();
    if (left === undefined) {
      throw new CryptoError("invalid_range", "frontier shorter than its size");
    }
    carry = nodeHash(left, carry);
  }
  nodes.push(carry);
  return { size: frontier.size + 1, nodes };
}

export function frontierRoot(frontier: Frontier): Hash32 {
  checkFrontier(frontier);
  const { nodes } = frontier;
  const last = nodes.at(-1);
  if (last === undefined) return sha256();
  return nodes
    .slice(0, -1)
    .reduceRight((acc, node) => nodeHash(node, acc), last);
}

// a frontier restored from storage must match its size, or every later root is silently wrong
function checkFrontier({ size, nodes }: Frontier): void {
  if (!isCount(size) || nodes.length !== popCount(size)) {
    throw new CryptoError(
      "invalid_range",
      `frontier has ${String(nodes.length)} nodes for size ${String(size)}`,
    );
  }
}

function popCount(n: number): number {
  let count = 0;
  for (let m = n; m > 0; m = half(m)) count += m % 2;
  return count;
}
