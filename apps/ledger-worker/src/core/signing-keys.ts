import {
  type KeysManifest,
  type NoteSigner,
  type NoteVerifier,
  SIGNATURE_ALGORITHMS,
  activeKey,
  isKeysManifest,
  signerFromJwk,
  toHex,
  verifierFromVkey,
} from "@pq-ledger/crypto-ts";
import { LedgerError } from "./errors.ts";

export interface SigningKeys {
  readonly manifest: KeysManifest;
  readonly signers: readonly NoteSigner[];
  readonly verifiers: readonly NoteVerifier[];
}

// a signer that is not the manifest's active key would publish checkpoints nobody can verify
export async function parseSigningKeys(
  keyName: string,
  manifestJson: string,
  privateJwks: readonly string[],
): Promise<SigningKeys> {
  const manifest = parseJson(manifestJson, "keys.json");
  if (!isKeysManifest(manifest)) {
    throw new LedgerError("invalid_config", "keys.json is not a v1 manifest");
  }
  const signers = await Promise.all(
    privateJwks.map((jwk) => signerFromJwk(keyName, parseJson(jwk, "jwk"))),
  );
  const algorithms = new Set(signers.map(({ algorithm }) => algorithm));
  if (
    signers.length !== SIGNATURE_ALGORITHMS.length ||
    algorithms.size !== signers.length
  ) {
    throw new LedgerError(
      "invalid_config",
      "need one private key per signature algorithm",
    );
  }
  const verifiers = await Promise.all(
    signers.map(({ name, algorithm, keyId }) => {
      const entry = activeKey(manifest, algorithm);
      if (entry?.name !== name || entry.key_id !== toHex(keyId)) {
        throw new LedgerError(
          "key_mismatch",
          `${algorithm} key ${name}+${toHex(keyId)} is not active in keys.json`,
        );
      }
      return verifierFromVkey(entry.vkey);
    }),
  );
  return { manifest, signers, verifiers };
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new LedgerError("invalid_config", `${what} is not JSON`, { cause });
  }
}
