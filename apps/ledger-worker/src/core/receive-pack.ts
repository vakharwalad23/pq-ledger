import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { LedgerError } from "./errors.ts";
import type { GitObject, GitObjectType, GitOid } from "./git-objects.ts";

export interface RefUpdate {
  readonly ref: string;
  readonly oldOid: GitOid | null;
  readonly newOid: GitOid;
}

export type PushStatus =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

const PACK_VERSION = 2;
const PACK_TYPE_CODES: Readonly<Record<GitObjectType, number>> = {
  commit: 1,
  tree: 2,
  blob: 3,
};
const ZERO_OID = "0".repeat(40);
const FLUSH = "0000";
const PKT_LEN_DIGITS = 4;
const PKT_LEN_HEX = 16;

// no side-band: the report comes back as plain pkt-lines, which is all a single-ref push needs
export function receivePackRequest(
  update: RefUpdate,
  objects: readonly GitObject[],
): Uint8Array {
  const { ref, oldOid, newOid } = update;
  const command = `${oldOid ?? ZERO_OID} ${newOid} ${ref}\0report-status\n`;
  return Buffer.concat([
    Buffer.from(pktLine(command) + FLUSH),
    encodePack(objects),
  ]);
}

// non-thin pack of whole objects; unchanged subtrees are referenced by oid and already on the server
export function encodePack(objects: readonly GitObject[]): Uint8Array {
  const header = Buffer.alloc(12);
  header.write("PACK", 0, "ascii");
  header.writeUInt32BE(PACK_VERSION, 4);
  header.writeUInt32BE(objects.length, 8);
  const parts = objects.flatMap(({ type, body }) => [
    objectHeader(PACK_TYPE_CODES[type], body.length),
    deflateSync(body),
  ]);
  const pack = Buffer.concat([header, ...parts]);
  return Buffer.concat([pack, createHash("sha1").update(pack).digest()]);
}

export function parseReportStatus(body: Uint8Array, ref: string): PushStatus {
  const lines = pktLines(Buffer.from(body));
  const [unpack, ...refs] = lines;
  const error = lines.find((line) => line.startsWith("ERR "));
  if (error !== undefined) return { ok: false, reason: error.slice(4) };
  if (unpack === undefined || !unpack.startsWith("unpack ")) {
    throw new LedgerError("invalid_git_report", "missing unpack status");
  }
  if (unpack !== "unpack ok") return { ok: false, reason: unpack };
  const status = refs.find((line) => line.split(" ")[1] === ref);
  if (status === `ok ${ref}`) return { ok: true };
  if (status?.startsWith(`ng ${ref} `)) {
    return { ok: false, reason: status.slice(`ng ${ref} `.length) };
  }
  throw new LedgerError("invalid_git_report", `no status for ${ref}`);
}

function objectHeader(typeCode: number, size: number): Uint8Array {
  const bytes: number[] = [];
  let byte = (typeCode << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return Uint8Array.from(bytes);
}

function pktLine(text: string): string {
  const length = Buffer.byteLength(text) + PKT_LEN_DIGITS;
  return length.toString(PKT_LEN_HEX).padStart(PKT_LEN_DIGITS, "0") + text;
}

function pktLines(data: Buffer): string[] {
  const lines: string[] = [];
  let offset = 0;
  while (offset + PKT_LEN_DIGITS <= data.length) {
    const length = Number.parseInt(
      data.toString("ascii", offset, offset + PKT_LEN_DIGITS),
      PKT_LEN_HEX,
    );
    const truncated = offset + length > data.length;
    if (
      Number.isNaN(length) ||
      (length > 0 && length < PKT_LEN_DIGITS) ||
      truncated
    ) {
      throw new LedgerError("invalid_git_report", "bad pkt-line length");
    }
    if (length === 0) break;
    lines.push(
      data
        .toString("utf8", offset + PKT_LEN_DIGITS, offset + length)
        .replace(/\n$/, ""),
    );
    offset += length;
  }
  return lines;
}
