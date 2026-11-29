import { LedgerError } from "./errors.ts";
import {
  FILE_MODE,
  type GitIdentity,
  type GitObject,
  type GitOid,
  type GitTreeEntry,
  TREE_MODE,
  blobObject,
  commitObject,
  treeObject,
} from "./git-objects.ts";

export interface GitFile {
  readonly path: string;
  readonly content: Uint8Array;
}

export type TreeReader = (
  oid: GitOid,
) => Promise<readonly GitTreeEntry[] | null>;

// existing tree entries keyed by directory path, "" is the root
export type BaseTrees = ReadonlyMap<string, readonly GitTreeEntry[]>;

export interface TreeUpdate {
  readonly root: GitOid;
  readonly objects: readonly GitObject[];
}

export interface CommitSpec {
  readonly base: BaseTrees;
  readonly files: readonly GitFile[];
  readonly parents: readonly GitOid[];
  readonly author: GitIdentity;
  // unix ms; git stores whole seconds
  readonly at: number;
  readonly message: string;
}

export interface BuiltCommit {
  readonly commit: GitOid;
  readonly tree: GitOid;
  // new blobs, rewritten trees and the commit: everything the pack must carry
  readonly objects: readonly GitObject[];
}

const ROOT = "";
const MS_PER_S = 1000;

// reads only the directories on the written paths, so cost tracks path depth, not repo size
export async function loadBaseTrees(
  readTree: TreeReader,
  rootTree: GitOid,
  paths: readonly string[],
): Promise<BaseTrees> {
  const trees = new Map([[ROOT, await mustReadTree(readTree, rootTree)]]);
  for (const dir of parentDirs(paths)) {
    const entry = trees
      .get(dirname(dir))
      ?.find(({ name, mode }) => name === basename(dir) && mode === TREE_MODE);
    if (entry !== undefined) {
      trees.set(dir, await mustReadTree(readTree, entry.oid));
    }
  }
  return trees;
}

export function applyFiles(
  base: BaseTrees,
  files: readonly GitFile[],
): TreeUpdate {
  const objects = new Map<GitOid, GitObject>();
  const changes = new Map<string, Map<string, GitTreeEntry>>();
  const stage = (dir: string, entry: GitTreeEntry): void => {
    const entries = changes.get(dir) ?? new Map<string, GitTreeEntry>();
    entries.set(entry.name, entry);
    changes.set(dir, entries);
  };
  for (const { path, content } of files) {
    const blob = blobObject(content);
    objects.set(blob.oid, blob);
    stage(dirname(path), {
      mode: FILE_MODE,
      name: basename(path),
      oid: blob.oid,
    });
  }
  const buildTree = (dir: string): GitObject => {
    const merged = new Map((base.get(dir) ?? []).map((e) => [e.name, e]));
    for (const [name, entry] of changes.get(dir) ?? []) merged.set(name, entry);
    const tree = treeObject([...merged.values()]);
    objects.set(tree.oid, tree);
    return tree;
  };
  // deepest first so every parent sees its rewritten children
  for (const dir of parentDirs(files.map(({ path }) => path)).reverse()) {
    const { oid } = buildTree(dir);
    stage(dirname(dir), { mode: TREE_MODE, name: basename(dir), oid });
  }
  const root = buildTree(ROOT);
  return { root: root.oid, objects: [...objects.values()] };
}

export function buildCommit(spec: CommitSpec): BuiltCommit {
  const { root, objects } = applyFiles(spec.base, spec.files);
  const commit = commitObject({
    tree: root,
    parents: spec.parents,
    author: spec.author,
    timestamp: Math.floor(spec.at / MS_PER_S),
    message: spec.message,
  });
  return { commit: commit.oid, tree: root, objects: [...objects, commit] };
}

// a missing tree must fail the seal; treating it as empty would drop committed files
async function mustReadTree(
  readTree: TreeReader,
  oid: GitOid,
): Promise<readonly GitTreeEntry[]> {
  const entries = await readTree(oid);
  if (entries === null) {
    throw new LedgerError("missing_git_tree", `tree ${oid} not found`);
  }
  return entries;
}

// every ancestor directory of the paths, parents before children, root excluded
function parentDirs(paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const path of paths) {
    const segments = path.split("/").slice(0, -1);
    segments.forEach((_, i) => dirs.add(segments.slice(0, i + 1).join("/")));
  }
  return [...dirs].sort((a, b) => depth(a) - depth(b));
}

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? ROOT : path.slice(0, slash);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function depth(dir: string): number {
  return dir === ROOT ? 0 : dir.split("/").length;
}
