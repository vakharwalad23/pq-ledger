import { toBase64 } from "./bytes.ts";
import { type JsonValue, canonicalJson } from "./canonical-json.ts";
import { sha256 } from "./hash.ts";

// hash_only clients send this in place of data; the app keeps data and can recompute the leaf
export function dataHash(data: JsonValue): string {
  return toBase64(sha256(new TextEncoder().encode(canonicalJson(data))));
}
