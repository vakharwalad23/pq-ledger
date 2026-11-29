import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  EMPTY_FRONTIER,
  type Frontier,
  type JsonValue,
  appendLeaf,
  canonicalJson,
  dataHash,
  encodeCheckpoint,
  frontierRoot,
  signNote,
  signerFromJwk,
  verifierFromVkey,
  verifyNote,
} from "@pq-ledger/crypto-ts";
import { checkpointOrigin } from "./entity.ts";
import { canonicalizeEvent } from "./event.ts";
import type { GitFile } from "./git-tree.ts";
import { entriesFile, initialRepoFiles, sealFiles } from "./repo-files.ts";
import { vectorTestKeys } from "./test-support.ts";

// testdata/vectors/repo.json pins the repo format shared with go/cmd/ledger-verify; UPDATE_VECTORS=1 rewrites it
const VECTOR_PATH = join(
  import.meta.dirname,
  "../../../../testdata/vectors/repo.json",
);
const ENTITY_ID = "acct_42";
const ORIGIN = checkpointOrigin("example.com/ledger/v1/", ENTITY_ID);
const FIRST_SEAL_AT = Date.UTC(2026, 10, 28, 10);
const SECOND_SEAL_AT = Date.UTC(2026, 10, 29, 10);
const RECEIVED_STEP_MS = 1000;
const JSON_INDENT = 2;
const BACKSLASH = String.fromCharCode(0x5c);
const HEX = 16;
const ESCAPE_DIGITS = 4;

interface RepoVector {
  readonly description: string;
  readonly origin: string;
  readonly files: Readonly<Record<string, string>>;
  // ledger-verify payloads export for the hash_only entries
  readonly payloads: string;
}

interface VectorEntry {
  readonly seq: number;
  readonly event: Readonly<Record<string, JsonValue>>;
  readonly hashOnly: boolean;
}

const decoder = new TextDecoder();

function appEvent(seq: number, data: JsonValue): Record<string, JsonValue> {
  return {
    event_id: `evt-${String(seq)}`,
    type: "record_updated",
    entity_id: ENTITY_ID,
    ts: FIRST_SEAL_AT - RECEIVED_STEP_MS * (10 - seq),
    actor: "user-7",
    data,
  };
}

// seal 1 holds full-mode entries 0..2, seal 2 hash_only entries 3..4 (non-ASCII data checks the JCS + dataHash path)
const ENTRIES: readonly VectorEntry[] = [
  { seq: 0, event: appEvent(0, { field: "name", to: "Ada" }), hashOnly: false },
  { seq: 1, event: appEvent(1, { field: "plan", to: "pro" }), hashOnly: false },
  { seq: 2, event: appEvent(2, [1, 2.5, true, null]), hashOnly: false },
  {
    seq: 3,
    event: appEvent(3, { memo: `caf${String.fromCodePoint(0xe9)}`, n: 1e21 }),
    hashOnly: true,
  },
  { seq: 4, event: appEvent(4, { amount: 12.5 }), hashOnly: true },
];

function ledgerEvent(entry: VectorEntry): JsonValue {
  if (!entry.hashOnly) return entry.event;
  const data = entry.event.data ?? null;
  return { ...entry.event, data: { sha256: dataHash(data) } };
}

async function buildVector(): Promise<RepoVector> {
  const keys = vectorTestKeys();
  const signers = await Promise.all(
    keys.privateJwks.map((jwk) =>
      signerFromJwk(keys.keyName, JSON.parse(jwk) as unknown),
    ),
  );
  let frontier: Frontier = EMPTY_FRONTIER;
  const sign = async (): Promise<string> =>
    signNote(
      encodeCheckpoint({
        origin: ORIGIN,
        size: frontier.size,
        root: frontierRoot(frontier),
        extensions: [],
      }),
      signers,
    );
  const files: GitFile[] = initialRepoFiles({
    entityId: ENTITY_ID,
    origin: ORIGIN,
    manifest: keys.manifest,
    checkpoint: await sign(),
  });
  for (const [fromSeq, toSeq, sealedAt] of [
    [0, 2, FIRST_SEAL_AT],
    [3, 4, SECOND_SEAL_AT],
  ] as const) {
    const lines = ENTRIES.slice(fromSeq, toSeq + 1).map((entry) => {
      const event = canonicalizeEvent(ledgerEvent(entry));
      frontier = appendLeaf(frontier, event.leafHash);
      return {
        seq: entry.seq,
        leafHash: event.leafHash,
        receivedAt: sealedAt - RECEIVED_STEP_MS * (toSeq + 1 - entry.seq),
        payload: entry.hashOnly ? null : event.json,
      };
    });
    const note = await sign();
    const root = frontierRoot(frontier);
    // later files win in fromEntries below, as a commit overwrites checkpoints/latest
    files.push(
      ...sealFiles({
        fromSeq,
        toSeq,
        root,
        note,
        entries: entriesFile(lines),
        sealedAt,
      }),
    );
  }
  const payloads = ENTRIES.filter(({ hashOnly }) => hashOnly)
    .map(({ seq, event }) => `${canonicalJson({ seq, event })}\n`)
    .join("");
  return {
    description:
      "entity repo as written by ledger-worker core/repo-files.ts, signed with the signed-note.json jwk test keys; payloads = ledger-verify export of the hash_only entries",
    origin: ORIGIN,
    files: Object.fromEntries(
      files.map(({ path, content }) => [path, decoder.decode(content)]),
    ),
    payloads,
  };
}

// the repo is ASCII-only; the em dash and test data go in as JSON \u escapes
function asciiJson(value: unknown): string {
  return `${JSON.stringify(value, null, JSON_INDENT)}\n`.replace(
    /[^\x00-\x7f]/g,
    (c) =>
      `${BACKSLASH}u${c.charCodeAt(0).toString(HEX).padStart(ESCAPE_DIGITS, "0")}`,
  );
}

function noteText(note: string): string {
  return note.slice(0, note.lastIndexOf("\n\n") + 1);
}

test("repo vector matches the files the worker writes", async () => {
  const built = await buildVector();
  if (process.env.UPDATE_VECTORS === "1") {
    writeFileSync(VECTOR_PATH, asciiJson(built));
  }
  const stored = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as RepoVector;
  assert.equal(stored.origin, built.origin);
  assert.equal(stored.payloads, built.payloads);
  assert.deepEqual(
    Object.keys(stored.files).sort(),
    Object.keys(built.files).sort(),
  );
  const verifiers = await Promise.all(
    vectorTestKeys().manifest.keys.map(({ vkey }) => verifierFromVkey(vkey)),
  );
  for (const [path, content] of Object.entries(built.files)) {
    const kept = stored.files[path];
    if (!path.startsWith("checkpoints/")) {
      assert.equal(kept, content, path);
      continue;
    }
    // ML-DSA signing is randomized, so only the signed text is compared
    assert.equal(noteText(kept ?? ""), noteText(content), path);
    const { verified } = await verifyNote(kept ?? "", verifiers);
    assert.equal(verified.length, verifiers.length, path);
  }
});
