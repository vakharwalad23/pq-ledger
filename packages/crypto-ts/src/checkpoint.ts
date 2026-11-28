import { fromBase64, toBase64 } from "./bytes.ts";
import { CryptoError } from "./errors.ts";
import { type Hash32, asHash32 } from "./hash.ts";

const SIZE_PATTERN = /^(?:0|[1-9][0-9]*)$/;
// signed-note text bans ASCII control characters; checkpoint lines must also be non-empty
const LINE_PATTERN = /^[^\x00-\x1f\x7f]+$/;

export interface Checkpoint {
  readonly origin: string;
  readonly size: number;
  readonly root: Hash32;
  readonly extensions: readonly string[];
}

export function encodeCheckpoint(checkpoint: Checkpoint): string {
  const { origin, size, root, extensions } = checkpoint;
  checkSize(size, String(size));
  const lines = [origin, String(size), toBase64(asHash32(root)), ...extensions];
  lines.forEach(checkLine);
  return lines.map((line) => `${line}\n`).join("");
}

export function parseCheckpoint(text: string): Checkpoint {
  if (!text.endsWith("\n")) throw invalid("checkpoint must end with a newline");
  const lines = text.slice(0, -1).split("\n");
  lines.forEach(checkLine);
  const [origin, sizeText, rootText, ...extensions] = lines;
  if (
    origin === undefined ||
    sizeText === undefined ||
    rootText === undefined
  ) {
    throw invalid("checkpoint needs origin, size and root lines");
  }
  if (!SIZE_PATTERN.test(sizeText)) throw invalid(`malformed size ${sizeText}`);
  const size = Number(sizeText);
  checkSize(size, sizeText);
  return { origin, size, root: asHash32(fromBase64(rootText)), extensions };
}

// ponytail: sizes cap at 2^53 (JS number); move to bigint if one entity ever nears that
function checkSize(size: number, text: string): void {
  if (!Number.isSafeInteger(size) || size < 0) throw invalid(`size ${text}`);
}

function checkLine(line: string): void {
  if (!LINE_PATTERN.test(line)) {
    throw invalid(`empty line or control character in ${JSON.stringify(line)}`);
  }
}

function invalid(message: string): CryptoError {
  return new CryptoError("invalid_checkpoint", message);
}
