import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
