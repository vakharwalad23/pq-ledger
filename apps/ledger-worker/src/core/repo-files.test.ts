import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asHash32,
  canonicalJson,
  leafHash,
  toBase64,
} from "@pq-ledger/crypto-ts";
import {
  checkpointPath,
  cosigFile,
  cosigPath,
  entriesFile,
  initialRepoFiles,
  sealFiles,
  sealMessage,
} from "./repo-files.ts";
import { hasCode, vectorTestKeys } from "./test-support.ts";

const keys = vectorTestKeys();
const decoder = new TextDecoder();
const NOTE = "example.com/ledger/v1/acct_42\n0\nroot\n\n- sig\n";

function filesOf(manifest = keys.manifest): Map<string, string> {
  const files = initialRepoFiles({
    entityId: "acct_42",
    origin: "example.com/ledger/v1/acct_42",
    manifest,
    checkpoint: NOTE,
  });
  return new Map(files.map((f) => [f.path, decoder.decode(f.content)]));
}

test("initial repo holds readme, keys and checkpoint 0 as latest", () => {
  const files = filesOf();
  assert.deepEqual([...files.keys()].sort(), [
    "README.md",
    "checkpoints/0",
    "checkpoints/latest",
    "keys/keys.json",
    "keys/ledger-ed25519.pub",
    "keys/ledger-mldsa65.pub",
  ]);
  assert.equal(files.get(checkpointPath(0)), NOTE);
  assert.equal(files.get("checkpoints/latest"), NOTE);
  assert.deepEqual(
    JSON.parse(files.get("keys/keys.json") ?? ""),
    keys.manifest,
  );
  const readme = files.get("README.md") ?? "";
  assert.match(readme, /acct_42/);
  assert.match(readme, /example\.com\/ledger\/v1\/acct_42/);
  assert.doesNotMatch(readme, /[^\x00-\x7f]/);
});

test("pub files hold the last key per algorithm", () => {
  const [mldsa, ed25519] = keys.manifest.keys;
  assert.ok(mldsa && ed25519);
  const next = { ...ed25519, key_id: "00000000", vkey: "next+00000000+AQ==" };
  const files = filesOf({ version: 1, keys: [mldsa, ed25519, next] });
  assert.equal(files.get("keys/ledger-mldsa65.pub"), `${mldsa.vkey}\n`);
  assert.equal(files.get("keys/ledger-ed25519.pub"), `${next.vkey}\n`);
});

test("manifest without a key per algorithm is invalid_config", () => {
  const [mldsa] = keys.manifest.keys;
  assert.ok(mldsa);
  assert.throws(
    () => filesOf({ version: 1, keys: [mldsa] }),
    hasCode("invalid_config"),
  );
});

test("seal files land in the UTC day dir of the seal time", () => {
  const seal = {
    fromSeq: 3,
    toSeq: 4,
    root: asHash32(new Uint8Array(32)),
    note: NOTE,
    entries: new TextEncoder().encode("d\ne\n"),
    // 23:59:59.999 UTC: still the 29th wherever the worker runs
    sealedAt: Date.UTC(2026, 10, 29, 23, 59, 59, 999),
  };
  const files = sealFiles(seal);
  assert.deepEqual(
    files.map(({ path }) => path),
    ["entries/2026/11/29/3-4.jsonl", "checkpoints/5", "checkpoints/latest"],
  );
  assert.equal(files[0]?.content, seal.entries);
  assert.equal(decoder.decode(files[1]?.content), NOTE);
  assert.equal(sealMessage(seal), `seal 3-4 size=5 root=${"A".repeat(43)}=`);
});

test("entries file: one JCS line per entry, event only when stored", () => {
  const event = { entity_id: "acct_42", event_id: "ev-0", n: 1 };
  const payload = canonicalJson(event);
  const leaf = leafHash(new TextEncoder().encode(payload));
  const text = decoder.decode(
    entriesFile([
      { seq: 0, leafHash: leaf, receivedAt: 5, payload },
      { seq: 1, leafHash: leaf, receivedAt: 6, payload: null },
    ]),
  );
  assert.equal(
    text,
    `{"event":${payload},"leaf_hash":"${toBase64(leaf)}","received_at":5,"seq":0}\n` +
      `{"leaf_hash":"${toBase64(leaf)}","received_at":6,"seq":1}\n`,
  );
  const [first = ""] = text.split("\n");
  const line = JSON.parse(first) as { event: typeof event; leaf_hash: string };
  const rederived = leafHash(
    new TextEncoder().encode(canonicalJson(line.event)),
  );
  assert.equal(toBase64(rederived), line.leaf_hash);
});

test("cosig file keeps one line per witness, sorted, newest line wins", () => {
  assert.equal(cosigPath(8), "checkpoints/8.cosig");
  const line = (name: string, sig: string): string => `-- ${name} ${sig}\n`;
  assert.equal(cosigFile(null, [line("b", "1")]), line("b", "1"));
  assert.equal(
    cosigFile(line("b", "1") + line("c", "1"), [
      line("a", "2"),
      line("c", "2"),
    ]),
    line("a", "2") + line("b", "1") + line("c", "2"),
  );
});
