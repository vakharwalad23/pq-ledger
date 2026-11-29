import type { GitObject, GitOid } from "../core/git-objects.ts";
import type { TreeReader } from "../core/git-tree.ts";
import type { PushStatus, RefUpdate } from "../core/receive-pack.ts";

export interface RepoHead {
  readonly commit: GitOid;
  readonly tree: GitOid;
}

export interface GitHead extends RepoHead {
  readonly parents: readonly GitOid[];
}

export interface LedgerRepo extends Disposable {
  head(): Promise<GitHead | null>;
  readTree: TreeReader;
  readFile(commit: GitOid, path: string): Promise<string | null>;
  push(update: RefUpdate, objects: readonly GitObject[]): Promise<PushStatus>;
}

export interface RepoHost {
  // creates the repo, or opens it if it already exists
  open(name: string, description: string): Promise<LedgerRepo>;
  // existing repo only; never creates one
  get(name: string): Promise<LedgerRepo>;
}

export interface IssuedToken {
  readonly id: string;
  readonly plaintext: string;
  readonly expiresAt: string;
}

export interface TokenInfo {
  readonly id: string;
  readonly scope: "read" | "write";
  readonly state: "active" | "expired" | "revoked";
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface RepoTokens extends Disposable {
  readonly remote: string;
  issueRead(ttlSeconds: number): Promise<IssuedToken>;
  list(): Promise<readonly TokenInfo[]>;
  // false: no such token in this repo
  revoke(tokenId: string): Promise<boolean>;
}
