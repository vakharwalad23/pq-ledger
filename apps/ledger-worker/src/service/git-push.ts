import { LedgerError } from "../core/errors.ts";
import type { GitOid } from "../core/git-objects.ts";
import type { BuiltCommit } from "../core/git-tree.ts";
import { MAIN_REF } from "../core/repo-files.ts";
import type { LedgerRepo } from "./repo.ts";

export type PushLog = (
  level: "info" | "error",
  event: "push_ok" | "push_fail",
  fields: Readonly<Record<string, unknown>>,
) => void;

export interface PushDeps {
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

type Attempt =
  | { readonly kind: "landed" }
  | { readonly kind: "head_moved"; readonly remote: GitOid | null }
  | { readonly kind: "failed"; readonly error: unknown };

// longer outages are left to the caller's own retry (the seal alarm)
const PUSH_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 250;

// fast-forward only: a head that is neither ours nor expected was written by someone else, never retried or forced
export async function pushCommit(
  repo: LedgerRepo,
  expectedHead: GitOid | null,
  built: BuiltCommit,
  deps: PushDeps,
  log: PushLog,
): Promise<void> {
  const started = deps.now();
  for (let attempt = 1; ; attempt += 1) {
    const result = await attemptPush(repo, expectedHead, built);
    switch (result.kind) {
      case "landed":
        log("info", "push_ok", {
          commit_sha: built.commit,
          attempt,
          duration_ms: deps.now() - started,
        });
        return;
      case "head_moved":
        throw new LedgerError(
          "git_push_rejected",
          `head is ${result.remote ?? "empty"}, expected ${expectedHead ?? "empty"}`,
        );
      case "failed":
        log("error", "push_fail", {
          commit_sha: built.commit,
          attempt,
          error_code: errorCode(result.error),
          error: errorMessage(result.error),
        });
        if (attempt === PUSH_ATTEMPTS) throw asError(result.error);
        await deps.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
        break;
      default:
        return result satisfies never;
    }
  }
}

// HEAD is read before every push: equal to ours means an earlier attempt landed even if its reply was lost
async function attemptPush(
  repo: LedgerRepo,
  expectedHead: GitOid | null,
  built: BuiltCommit,
): Promise<Attempt> {
  try {
    const remote = (await repo.head())?.commit ?? null;
    if (remote === built.commit) return { kind: "landed" };
    if (remote !== expectedHead) return { kind: "head_moved", remote };
    const status = await repo.push(
      { ref: MAIN_REF, oldOid: expectedHead, newOid: built.commit },
      built.objects,
    );
    if (status.ok) return { kind: "landed" };
    return {
      kind: "failed",
      error: new LedgerError("git_push_rejected", status.reason),
    };
  } catch (error) {
    return { kind: "failed", error };
  }
}

function errorCode(error: unknown): string {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "unknown";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new LedgerError("git_push_http", String(error));
}
