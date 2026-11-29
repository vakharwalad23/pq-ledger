import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { LedgerError } from "./errors.ts";

export type GitOid = string & { readonly __brand: "GitOid" };
export type GitObjectType = "blob" | "tree" | "commit";

export interface GitObject {
  readonly type: GitObjectType;
  readonly oid: GitOid;
  readonly body: Uint8Array;
}

export interface GitTreeEntry {
  readonly mode: string;
  readonly name: string;
  readonly oid: GitOid;
}

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

export interface GitCommitInput {
  readonly tree: GitOid;
  readonly parents: readonly GitOid[];
  readonly author: GitIdentity;
  readonly timestamp: number;
  readonly message: string;
}

export const TREE_MODE = "40000";
export const FILE_MODE = "100644";

const OID_PATTERN = /^[0-9a-f]{40}$/;
const NAME_FORBIDDEN = /[/\0]/;
const IDENTITY_FORBIDDEN = /[<>\n]/;

const encoder = new TextEncoder();

export function asGitOid(text: string): GitOid {
  if (!OID_PATTERN.test(text)) throw invalid(`not a git oid: ${text}`);
  return text as GitOid;
}

export function blobObject(content: Uint8Array): GitObject {
  return gitObject("blob", content);
}

export function treeObject(entries: readonly GitTreeEntry[]): GitObject {
  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(sortKey(a), sortKey(b)),
  );
  const parts = sorted.flatMap(({ mode, name, oid }) => {
    if (
      name === "" ||
      name === "." ||
      name === ".." ||
      NAME_FORBIDDEN.test(name)
    ) {
      throw invalid(`bad tree entry name: ${name}`);
    }
    return [encoder.encode(`${mode} ${name}\0`), Buffer.from(oid, "hex")];
  });
  return gitObject("tree", Buffer.concat(parts));
}

export function commitObject(input: GitCommitInput): GitObject {
  const { tree, parents, author, timestamp, message } = input;
  const signature = `${identity(author)} ${String(timestamp)} +0000`;
  const lines = [
    `tree ${tree}`,
    ...parents.map((parent) => `parent ${parent}`),
    `author ${signature}`,
    `committer ${signature}`,
  ];
  return gitObject(
    "commit",
    encoder.encode(`${lines.join("\n")}\n\n${message}\n`),
  );
}

function gitObject(type: GitObjectType, body: Uint8Array): GitObject {
  const oid = createHash("sha1")
    .update(`${type} ${String(body.length)}\0`)
    .update(body)
    .digest("hex") as GitOid;
  return { type, oid, body };
}

// git orders tree entries by name bytes, with subtrees compared as if suffixed by "/"
function sortKey({ mode, name }: GitTreeEntry): Buffer {
  return Buffer.from(mode === TREE_MODE ? `${name}/` : name);
}

function identity({ name, email }: GitIdentity): string {
  if (IDENTITY_FORBIDDEN.test(name) || IDENTITY_FORBIDDEN.test(email)) {
    throw invalid("identity must not contain <, > or newline");
  }
  return `${name} <${email}>`;
}

function invalid(message: string): LedgerError {
  return new LedgerError("invalid_git_object", message);
}
