import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerError } from "./errors.ts";
import { type TestKeyVector, type TestKeys, testKeys } from "./test-keys.ts";

export interface TempRepo extends Disposable {
  readonly git: (
    args: readonly string[],
    input?: Uint8Array | string,
  ) => string;
}

export function tempBareRepo(): TempRepo {
  const dir = mkdtempSync(join(tmpdir(), "ledger-git-"));
  const git = (args: readonly string[], input?: Uint8Array | string): string =>
    execFileSync("git", ["-C", dir, ...args], {
      input: input ?? "",
    }).toString();
  git(["init", "--bare", "--quiet", "--initial-branch=main"]);
  return {
    git,
    [Symbol.dispose]: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function loadVector(name: string): unknown {
  const path = join(
    import.meta.dirname,
    `../../../../testdata/vectors/${name}.json`,
  );
  return JSON.parse(readFileSync(path, "utf8"));
}

export function vectorTestKeys(): TestKeys {
  const vector = loadVector("signed-note") as { jwk: TestKeyVector };
  return testKeys(vector.jwk);
}

export function hasCode(code: LedgerError["code"]): (err: unknown) => boolean {
  return (err) => err instanceof LedgerError && err.code === code;
}
