import { readFileSync } from "node:fs";
import { CryptoError } from "./errors.ts";

export function loadVector(name: string): unknown {
  const url = new URL(
    `../../../testdata/vectors/${name}.json`,
    import.meta.url,
  );
  return JSON.parse(readFileSync(url, "utf8"));
}

export function hasCode(code: CryptoError["code"]): (err: unknown) => boolean {
  return (err) => err instanceof CryptoError && err.code === code;
}
