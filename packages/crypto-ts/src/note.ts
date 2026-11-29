import type { webcrypto } from "node:crypto";
import {
  concat,
  equalBytes,
  fromBase64,
  fromBase64Url,
  toBase64,
  toBase64Url,
  toHex,
} from "./bytes.ts";
import type { CosignatureAlgorithm } from "./cosignature.ts";
import { CryptoError } from "./errors.ts";
import {
  KEY_ID_LENGTH,
  SIGNATURE_ALGORITHMS,
  type SignatureAlgorithm,
  isValidKeyName,
  keyId,
} from "./keyid.ts";

// taken from the global subtle so it is Node's or workerd's key type, whichever compiles this
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const SIGNATURE_PREFIX = "\u2014 ";
const SIGNATURE_SEPARATOR = "\n\n";
// bounds verification work on untrusted notes; same cap as Go x/mod/sumdb/note
const MAX_SIGNATURES = 100;
const TEXT_PATTERN = /^[^\x00-\x09\x0b-\x1f\x7f]+$/;

const encoder = new TextEncoder();

export interface NoteSigner {
  readonly name: string;
  readonly keyId: Uint8Array;
  readonly algorithm: SignatureAlgorithm;
  readonly privateKey: CryptoKey;
}

export interface NoteVerifier {
  readonly name: string;
  readonly keyId: Uint8Array;
  readonly algorithm: SignatureAlgorithm | CosignatureAlgorithm;
  readonly verify: (
    text: Uint8Array<ArrayBuffer>,
    signature: Uint8Array<ArrayBuffer>,
  ) => Promise<boolean>;
}

export interface VerifiedNote {
  readonly text: string;
  readonly verified: readonly NoteVerifier[];
}

export async function signerFromJwk(
  name: string,
  jwk: unknown,
): Promise<NoteSigner> {
  checkKeyName(name);
  if (typeof jwk !== "object" || jwk === null) {
    throw new CryptoError("invalid_key", "jwk must be an object");
  }
  const fields = jwk as Readonly<Record<string, unknown>>;
  const spec = SIGNATURE_ALGORITHMS.find(({ jwk: shape }) =>
    Object.entries(shape).every(([k, v]) => fields[k] === v),
  );
  if (spec === undefined) {
    throw new CryptoError(
      "invalid_key",
      "jwk is not an ML-DSA-65 or Ed25519 key",
    );
  }
  const encodedPublic = fields[spec.publicField];
  if (typeof encodedPublic !== "string") {
    throw new CryptoError("invalid_key", `jwk has no ${spec.publicField}`);
  }
  const publicKey = fromBase64Url(encodedPublic);
  return {
    name,
    keyId: await keyId(name, spec.sigType, publicKey),
    algorithm: spec.alg,
    privateKey: await importJwk(spec.alg, { ...fields, ...spec.jwk }, "sign"),
  };
}

export async function verifierFromVkey(vkey: string): Promise<NoteVerifier> {
  const { name, idHex, typed } = parseVkey(vkey);
  const spec = SIGNATURE_ALGORITHMS.find(({ sigType }) =>
    equalBytes(typed.subarray(0, sigType.length), sigType),
  );
  if (spec === undefined) {
    throw new CryptoError("invalid_key", `unknown signature type in ${name}`);
  }
  const publicKey = typed.subarray(spec.sigType.length);
  const id = await keyId(name, spec.sigType, publicKey);
  if (toHex(id) !== idHex) {
    throw new CryptoError("invalid_key", `key id ${idHex} does not match key`);
  }
  const jwk = { ...spec.jwk, [spec.publicField]: toBase64Url(publicKey) };
  const key = await importJwk(spec.alg, jwk, "verify");
  return {
    name,
    keyId: id,
    algorithm: spec.alg,
    verify: (text, signature) =>
      crypto.subtle.verify(spec.alg, key, signature, text),
  };
}

export function parseVkey(vkey: string): {
  name: string;
  idHex: string;
  typed: Uint8Array<ArrayBuffer>;
} {
  // base64 may itself contain '+', so only the first two separate fields
  const [name = "", idHex = "", ...rest] = vkey.split("+");
  checkKeyName(name);
  return { name, idHex, typed: fromBase64(rest.join("+")) };
}

export async function signNote(
  text: string,
  signers: readonly NoteSigner[],
): Promise<string> {
  checkText(text);
  if (signers.length === 0) throw malformed("at least one signer is required");
  const message = encoder.encode(text);
  const lines = await Promise.all(
    signers.map(async ({ name, keyId: id, algorithm, privateKey }) => {
      checkKeyName(name);
      const signature = await crypto.subtle.sign(
        algorithm,
        privateKey,
        message,
      );
      const encoded = toBase64(concat(id, new Uint8Array(signature)));
      return `${SIGNATURE_PREFIX}${name} ${encoded}\n`;
    }),
  );
  return `${text}\n${lines.join("")}`;
}

// C2SP / x/mod semantics: unknown keys are skipped, a bad signature from a known key rejects the note
export async function verifyNote(
  note: string,
  verifiers: readonly NoteVerifier[],
): Promise<VerifiedNote> {
  const split = note.lastIndexOf(SIGNATURE_SEPARATOR);
  if (split < 0) throw malformed("no blank line before signatures");
  const text = note.slice(0, split + 1);
  const block = note.slice(split + SIGNATURE_SEPARATOR.length);
  checkText(text);
  if (!block.endsWith("\n"))
    throw malformed("signatures must end with a newline");
  const lines = block.slice(0, -1).split("\n");
  if (lines.length > MAX_SIGNATURES) throw malformed("too many signatures");

  // copied so it is ArrayBuffer-backed under both Node and workerd typings
  const message = new Uint8Array(encoder.encode(text));
  const verified: NoteVerifier[] = [];
  for (const line of lines) {
    const { name, id, signature } = parseSignatureLine(line);
    const verifier = verifiers.find(
      (v) => v.name === name && equalBytes(v.keyId, id),
    );
    if (verifier === undefined) continue;
    if (verified.includes(verifier)) {
      throw malformed(`duplicate signature from ${name}`);
    }
    if (!(await verifier.verify(message, signature))) {
      throw new CryptoError("invalid_signature", `bad signature from ${name}`);
    }
    verified.push(verifier);
  }
  if (verified.length === 0) {
    throw new CryptoError("invalid_signature", "no signature from a known key");
  }
  return { text, verified };
}

export function parseSignatureLine(line: string): {
  name: string;
  id: Uint8Array;
  signature: Uint8Array<ArrayBuffer>;
} {
  if (!line.startsWith(SIGNATURE_PREFIX)) {
    throw malformed("signature line must start with an em dash and a space");
  }
  const [name = "", encoded = "", ...extra] = line
    .slice(SIGNATURE_PREFIX.length)
    .split(" ");
  if (!isValidKeyName(name) || extra.length > 0) {
    throw malformed("signature line must be '<name> <base64>'");
  }
  const raw = fromBase64(encoded);
  if (raw.length <= KEY_ID_LENGTH) throw malformed("signature too short");
  return {
    name,
    id: raw.subarray(0, KEY_ID_LENGTH),
    signature: raw.subarray(KEY_ID_LENGTH),
  };
}

export async function importJwk(
  alg: string,
  // workerd's JsonWebKey requires kty
  jwk: webcrypto.JsonWebKey & { readonly kty: string },
  usage: "sign" | "verify",
): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey("jwk", jwk, alg, false, [usage]);
  } catch (cause) {
    throw new CryptoError("invalid_key", `cannot import ${alg} key`, {
      cause,
    });
  }
}

// signed-note text: non-empty, newline-terminated, no ASCII control characters but newline
function checkText(text: string): void {
  if (
    !text.endsWith("\n") ||
    !TEXT_PATTERN.test(text) ||
    !text.isWellFormed()
  ) {
    throw malformed(
      "text must end in a newline and contain no control characters",
    );
  }
}

function checkKeyName(name: string): void {
  if (!isValidKeyName(name)) {
    throw new CryptoError(
      "invalid_key",
      `invalid key name ${JSON.stringify(name)}`,
    );
  }
}

function malformed(message: string): CryptoError {
  return new CryptoError("invalid_note", message);
}
