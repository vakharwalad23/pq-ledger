const KEY_ID_LENGTH = 4;
const NAME_SEPARATOR = 0x0a;
const SIG_TYPE_UNASSIGNED = 0xff;
const MLDSA65_IDENTIFIER = "ML-DSA-65";

const encoder = new TextEncoder();

export const SIG_TYPE_ED25519: Uint8Array = Uint8Array.of(0x01);

// C2SP signed-note assigns no ML-DSA-65 byte; 0xff + long identifier is its rule for unassigned types
export const SIG_TYPE_MLDSA65: Uint8Array = Uint8Array.of(
  SIG_TYPE_UNASSIGNED,
  ...encoder.encode(MLDSA65_IDENTIFIER),
);

export function isValidKeyName(name: string): boolean {
  return /^[^\s+]+$/u.test(name);
}

export async function keyId(
  name: string,
  sigType: Uint8Array,
  publicKey: Uint8Array,
): Promise<Uint8Array> {
  const input = concat(
    encoder.encode(name),
    Uint8Array.of(NAME_SEPARATOR),
    sigType,
    publicKey,
  );
  const digest = await crypto.subtle.digest("SHA-256", input);
  return new Uint8Array(digest, 0, KEY_ID_LENGTH);
}

export async function verifierKey(
  name: string,
  sigType: Uint8Array,
  publicKey: Uint8Array,
): Promise<string> {
  const id = await keyId(name, sigType, publicKey);
  return `${name}+${toHex(id)}+${toBase64(concat(sigType, publicKey))}`;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
