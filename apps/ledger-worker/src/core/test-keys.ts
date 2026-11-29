import type { KeysManifest } from "@pq-ledger/crypto-ts";

// shape of testdata/vectors/signed-note.json "jwk": test-only keys, never deployed
export interface TestKeyVector {
  readonly name: string;
  readonly keys: readonly {
    readonly jwk: Readonly<Record<string, string>>;
    readonly vkey: string;
  }[];
}

export interface TestKeys {
  readonly keyName: string;
  readonly manifest: KeysManifest;
  readonly manifestJson: string;
  readonly privateJwks: readonly string[];
}

const CREATED_AT = "2026-11-28T00:00:00.000Z";

export function testKeys(vector: TestKeyVector): TestKeys {
  const manifest: KeysManifest = {
    version: 1,
    keys: vector.keys.map(({ jwk, vkey }) => ({
      name: vector.name,
      alg: jwk.kty === "AKP" ? "ML-DSA-65" : "Ed25519",
      key_id: vkey.split("+")[1] ?? "",
      vkey,
      created_at: CREATED_AT,
      valid_from: CREATED_AT,
    })),
  };
  return {
    keyName: vector.name,
    manifest,
    manifestJson: JSON.stringify(manifest),
    privateJwks: vector.keys.map(({ jwk }) => JSON.stringify(jwk)),
  };
}
