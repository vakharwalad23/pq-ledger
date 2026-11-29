import { concat, equalBytes, toBase64Url, toHex } from "./bytes.ts";
import { parseCheckpoint } from "./checkpoint.ts";
import { CryptoError } from "./errors.ts";
import { keyId } from "./keyid.ts";
import {
  type NoteVerifier,
  importJwk,
  parseSignatureLine,
  parseVkey,
  verifyNote,
} from "./note.ts";

const TIMESTAMP_SIZE = 8;
const MAX_TIMESTAMP = 2n ** 63n - 1n;
const MAX_FIELD_LENGTH = 255;
const ED25519_HEADER = "cosignature/v1\ntime ";
const SUBTREE_LABEL = "subtree/v1\n\0";
const UINT64_SIZE = 8;

const encoder = new TextEncoder();

// C2SP tlog-cosignature algorithms; the type byte prefixes the public key in the vkey
const COSIGNATURE_ALGORITHMS = [
  {
    alg: "Ed25519-cosignature",
    sigType: Uint8Array.of(0x04),
    webCrypto: "Ed25519",
    jwk: { kty: "OKP", crv: "Ed25519" },
    publicField: "x",
  },
  {
    alg: "ML-DSA-44-cosignature",
    sigType: Uint8Array.of(0x06),
    webCrypto: "ML-DSA-44",
    jwk: { kty: "AKP", alg: "ML-DSA-44" },
    publicField: "pub",
  },
] as const;

export type CosignatureAlgorithm =
  (typeof COSIGNATURE_ALGORITHMS)[number]["alg"];

type CosignatureSpec = (typeof COSIGNATURE_ALGORITHMS)[number];

// a witness key of type 0x04 (Ed25519) or 0x06 (ML-DSA-44); verifyNote over checkpoint + cosig lines checks it
export async function cosignerFromVkey(vkey: string): Promise<NoteVerifier> {
  const { name, idHex, typed } = parseVkey(vkey);
  const spec = COSIGNATURE_ALGORITHMS.find(({ sigType }) =>
    equalBytes(typed.subarray(0, sigType.length), sigType),
  );
  if (spec === undefined) {
    throw new CryptoError(
      "invalid_key",
      `${name}: not an Ed25519 or ML-DSA-44 cosignature key`,
    );
  }
  const publicKey = typed.subarray(spec.sigType.length);
  const id = await keyId(name, spec.sigType, publicKey);
  if (toHex(id) !== idHex) {
    throw new CryptoError("invalid_key", `key id ${idHex} does not match key`);
  }
  const key = await importJwk(
    spec.webCrypto,
    { ...spec.jwk, [spec.publicField]: toBase64Url(publicKey) },
    "verify",
  );
  return {
    name,
    keyId: id,
    algorithm: spec.alg,
    verify: async (text, signature) => {
      if (signature.length <= TIMESTAMP_SIZE) return false;
      const timestamp = new DataView(
        signature.buffer,
        signature.byteOffset,
      ).getBigUint64(0);
      if (timestamp > MAX_TIMESTAMP) return false;
      const message = cosignedMessage(spec, name, timestamp, text);
      if (message === null) return false;
      return crypto.subtle.verify(
        spec.webCrypto,
        key,
        signature.subarray(TIMESTAMP_SIZE),
        message,
      );
    },
  };
}

// returns the cosigner's line from a witness reply (lines from other keys are ignored, as C2SP requires); throws unless it verifies
export async function verifyCosignature(
  checkpoint: string,
  reply: string,
  cosigner: NoteVerifier,
): Promise<string> {
  await verifyNote(`${checkpoint}\n${reply}`, [cosigner]);
  const line = reply.split("\n").find((candidate) => {
    if (candidate === "") return false;
    const { name, id } = parseSignatureLine(candidate);
    return name === cosigner.name && equalBytes(id, cosigner.keyId);
  });
  if (line === undefined) {
    throw new CryptoError("invalid_signature", `no line from ${cosigner.name}`);
  }
  return `${line}\n`;
}

// Ed25519 covers every checkpoint line; ML-DSA-44 covers origin, size and root and binds the cosigner name
function cosignedMessage(
  spec: CosignatureSpec,
  name: string,
  timestamp: bigint,
  text: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> | null {
  if (spec.alg === "Ed25519-cosignature") {
    return concat(
      encoder.encode(`${ED25519_HEADER}${String(timestamp)}\n`),
      text,
    );
  }
  const checkpoint = parseCheckpoint(new TextDecoder().decode(text));
  const nameBytes = encoder.encode(name);
  const origin = encoder.encode(checkpoint.origin);
  if (nameBytes.length > MAX_FIELD_LENGTH || origin.length > MAX_FIELD_LENGTH) {
    return null;
  }
  return concat(
    encoder.encode(SUBTREE_LABEL),
    Uint8Array.of(nameBytes.length),
    nameBytes,
    uint64(timestamp),
    Uint8Array.of(origin.length),
    origin,
    uint64(0n),
    uint64(BigInt(checkpoint.size)),
    checkpoint.root,
  );
}

function uint64(value: bigint): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(UINT64_SIZE);
  new DataView(bytes.buffer).setBigUint64(0, value);
  return bytes;
}
