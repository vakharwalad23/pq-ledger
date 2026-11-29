import { SIGNATURE_ALGORITHMS, type SignatureAlgorithm } from "./keyid.ts";

export const MANIFEST_VERSION = 1;

// file stems shared by keygen output and entity repos: private-<stem>.jwk, keys/ledger-<stem>.pub
export const KEY_FILE_STEMS = {
  "ML-DSA-65": "mldsa65",
  Ed25519: "ed25519",
} as const satisfies Record<SignatureAlgorithm, string>;

export interface KeyEntry {
  readonly name: string;
  readonly alg: SignatureAlgorithm;
  readonly key_id: string;
  readonly vkey: string;
  readonly created_at: string;
  readonly valid_from: string;
}

export interface KeysManifest {
  readonly version: typeof MANIFEST_VERSION;
  readonly keys: readonly KeyEntry[];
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

// keys.json is append-only, so the last entry per algorithm is the active key
export function activeKey(
  manifest: KeysManifest,
  alg: SignatureAlgorithm,
): KeyEntry | undefined {
  return manifest.keys.findLast((k) => k.alg === alg);
}

export function vkeyFileName(alg: SignatureAlgorithm): string {
  return `ledger-${KEY_FILE_STEMS[alg]}.pub`;
}

function isKeyEntry(value: unknown): value is KeyEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    SIGNATURE_ALGORITHMS.some(({ alg }) => alg === entry.alg) &&
    ["name", "key_id", "vkey", "created_at", "valid_from"].every(
      (field) => typeof entry[field] === "string",
    )
  );
}
