import { createHash } from "node:crypto";
import { CryptoError } from "./errors.ts";

const HASH_SIZE = 32;
const LEAF_PREFIX = Uint8Array.of(0x00);
const NODE_PREFIX = Uint8Array.of(0x01);

export type Hash32 = Uint8Array<ArrayBuffer> & { readonly __brand: "Hash32" };

export function asHash32(bytes: Uint8Array<ArrayBuffer>): Hash32 {
  if (bytes.length !== HASH_SIZE) {
    throw new CryptoError(
      "invalid_hash",
      `hash must be ${String(HASH_SIZE)} bytes, got ${String(bytes.length)}`,
    );
  }
  return bytes as Hash32;
}

// sync digest: LedgerDO hashes inside transactionSync, which cannot await Web Crypto
export function sha256(...parts: readonly Uint8Array[]): Hash32 {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return asHash32(new Uint8Array(hash.digest()));
}

export function leafHash(data: Uint8Array): Hash32 {
  return sha256(LEAF_PREFIX, data);
}

export function nodeHash(left: Hash32, right: Hash32): Hash32 {
  return sha256(NODE_PREFIX, left, right);
}
