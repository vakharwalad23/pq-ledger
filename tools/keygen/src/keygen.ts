import type { webcrypto } from "node:crypto";
import {
  SIG_TYPE_ED25519,
  SIG_TYPE_MLDSA65,
  keyId,
  toHex,
  verifierKey,
} from "@pq-ledger/crypto-ts";

export const MANIFEST_VERSION = 1;

export type KeygenErrorCode =
  "invalid_args" | "invalid_manifest" | "out_exists" | "keygen_failed";

export class KeygenError extends Error {
  readonly code: KeygenErrorCode;

  constructor(code: KeygenErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const ALGORITHMS = [
  {
    alg: "ML-DSA-65",
    sigType: SIG_TYPE_MLDSA65,
    publicField: "pub",
    file: "mldsa65",
  },
  {
    alg: "Ed25519",
    sigType: SIG_TYPE_ED25519,
    publicField: "x",
    file: "ed25519",
  },
] as const;

export type Algorithm = (typeof ALGORITHMS)[number]["alg"];

export interface KeyEntry {
  readonly name: string;
  readonly alg: Algorithm;
  readonly key_id: string;
  readonly vkey: string;
  readonly created_at: string;
  readonly valid_from: string;
}

export interface KeysManifest {
  readonly version: typeof MANIFEST_VERSION;
  readonly keys: readonly KeyEntry[];
}

export interface KeyChange {
  readonly alg: Algorithm;
  readonly from_key_id: string | null;
  readonly to_key_id: string;
}

export interface RotationManifest {
  readonly rotated_at: string;
  readonly changes: readonly KeyChange[];
}

export interface GeneratedKey {
  readonly entry: KeyEntry;
  readonly file: string;
  readonly privateJwk: webcrypto.JsonWebKey;
}

export async function generateKeys(
  name: string,
  now: Date,
  validFrom: Date,
): Promise<GeneratedKey[]> {
  return Promise.all(
    ALGORITHMS.map(async ({ alg, sigType, publicField, file }) => {
      const pair = await crypto.subtle.generateKey(alg, true, [
        "sign",
        "verify",
      ]);
      if (!("privateKey" in pair)) {
        throw new KeygenError("keygen_failed", `${alg} returned no key pair`);
      }
      const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const publicKey = jwkBytes(privateJwk, publicField);
      const entry: KeyEntry = {
        name,
        alg,
        key_id: toHex(await keyId(name, sigType, publicKey)),
        vkey: await verifierKey(name, sigType, publicKey),
        created_at: now.toISOString(),
        valid_from: validFrom.toISOString(),
      };
      return { entry, file, privateJwk };
    }),
  );
}

export function rotate(
  previous: KeysManifest,
  next: readonly GeneratedKey[],
  now: Date,
): { manifest: KeysManifest; rotation: RotationManifest } {
  const added = next.map((k) => k.entry);
  const changes = added.map(({ alg, key_id }) => ({
    alg,
    // last entry per algorithm is the active key; keys.json is append-only
    from_key_id: previous.keys.findLast((k) => k.alg === alg)?.key_id ?? null,
    to_key_id: key_id,
  }));
  return {
    manifest: { version: MANIFEST_VERSION, keys: [...previous.keys, ...added] },
    rotation: { rotated_at: now.toISOString(), changes },
  };
}

export function isKeysManifest(value: unknown): value is KeysManifest {
  if (typeof value !== "object" || value === null) return false;
  const { version, keys } = value as Record<string, unknown>;
  return (
    version === MANIFEST_VERSION &&
    Array.isArray(keys) &&
    keys.every(isKeyEntry)
  );
}

function isKeyEntry(value: unknown): value is KeyEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    ALGORITHMS.some(({ alg }) => alg === entry.alg) &&
    ["name", "key_id", "vkey", "created_at", "valid_from"].every(
      (field) => typeof entry[field] === "string",
    )
  );
}

function jwkBytes(jwk: webcrypto.JsonWebKey, field: string): Uint8Array {
  const value: unknown = (jwk as Record<string, unknown>)[field];
  if (typeof value !== "string") {
    throw new KeygenError("keygen_failed", `exported jwk has no ${field}`);
  }
  return Buffer.from(value, "base64url");
}
