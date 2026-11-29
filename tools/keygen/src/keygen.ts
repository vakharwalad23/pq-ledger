import type { webcrypto } from "node:crypto";
import {
  type KeyEntry,
  type KeysManifest,
  MANIFEST_VERSION,
  SIGNATURE_ALGORITHMS,
  type SignatureAlgorithm,
  activeKey,
  keyId,
  toHex,
  verifierKey,
} from "@pq-ledger/crypto-ts";

type KeygenErrorCode =
  "invalid_args" | "invalid_manifest" | "out_exists" | "keygen_failed";

export class KeygenError extends Error {
  readonly code: KeygenErrorCode;

  constructor(code: KeygenErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const KEY_FILES = {
  "ML-DSA-65": "mldsa65",
  Ed25519: "ed25519",
} as const satisfies Record<SignatureAlgorithm, string>;

interface KeyChange {
  readonly alg: SignatureAlgorithm;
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
    SIGNATURE_ALGORITHMS.map(async ({ alg, sigType, publicField }) => {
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
      return { entry, file: KEY_FILES[alg], privateJwk };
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
    from_key_id: activeKey(previous, alg)?.key_id ?? null,
    to_key_id: key_id,
  }));
  return {
    manifest: { version: MANIFEST_VERSION, keys: [...previous.keys, ...added] },
    rotation: { rotated_at: now.toISOString(), changes },
  };
}

function jwkBytes(jwk: webcrypto.JsonWebKey, field: string): Uint8Array {
  const value: unknown = (jwk as Record<string, unknown>)[field];
  if (typeof value !== "string") {
    throw new KeygenError("keygen_failed", `exported jwk has no ${field}`);
  }
  return Buffer.from(value, "base64url");
}
