import {
  type Hash32,
  asHash32,
  cosignerFromVkey,
  fromBase64,
  keyId,
  parseCheckpoint,
  toBase64,
  verifierKey,
  verifyConsistency,
  verifyNote,
} from "@pq-ledger/crypto-ts";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import cosignatureVectors from "../../../testdata/vectors/cosignature.json";
import { artifactsRepoHost } from "../src/adapters/artifacts-repo.ts";
import { sqlLedgerStore } from "../src/adapters/sql-store.ts";
import type { LedgerEvent } from "../src/core/event.ts";
import { cosigPath } from "../src/core/repo-files.ts";
import type { AddCheckpointReply } from "../src/core/witness-protocol.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import {
  type CosignDeps,
  type ExternalWitness,
  collectCosignatures,
  pushPendingCosign,
} from "../src/service/cosign.ts";
import type { LedgerStore } from "../src/service/ledger.ts";
import {
  AUTHOR,
  REQUEST_ID,
  type Stub,
  WITNESS,
  newEntity,
  noLog,
  readText,
  seedKeys,
} from "./support.ts";

const encoder = new TextEncoder();
const SIGNATURE_PREFIX = "\u2014 ";
const COSIGNED_AT = 1_790_000_000n;

interface FakeWitness extends ExternalWitness {
  readonly addCheckpoint: (
    url: string,
    body: string,
  ) => Promise<AddCheckpointReply>;
  readonly requests: string[];
  // origin -> latest cosigned size and root, as a tlog-witness keeps it
  readonly held: Map<string, { size: number; root: Hash32 }>;
  reject: number | null;
}

// a tlog-witness that checks old size and consistency, then cosigns with Ed25519 (0x04)
async function fakeWitness(
  name: string,
  signWith?: CryptoKey,
): Promise<FakeWitness> {
  const pair = await ed25519Pair();
  const exported = await crypto.subtle.exportKey("raw", pair.publicKey);
  if (!(exported instanceof ArrayBuffer)) throw new Error("raw export");
  const raw = new Uint8Array(exported);
  const sigType = Uint8Array.of(0x04);
  const id = await keyId(name, sigType, raw);
  const witness: FakeWitness = {
    name,
    url: `https://${name}`,
    vkey: await verifierKey(name, sigType, raw),
    requests: [],
    held: new Map(),
    reject: null,
    addCheckpoint: async (_url, body) => {
      witness.requests.push(body);
      if (witness.reject !== null) {
        return { kind: "rejected", status: witness.reject };
      }
      const split = body.indexOf("\n\n");
      const [oldLine = "", ...proofLines] = body.slice(0, split).split("\n");
      const note = body.slice(split + 2);
      const text = note.slice(0, note.lastIndexOf("\n\n") + 1);
      const checkpoint = parseCheckpoint(text);
      const oldSize = Number(oldLine.replace("old ", ""));
      const held = witness.held.get(checkpoint.origin);
      if (oldSize !== (held?.size ?? 0)) {
        return { kind: "conflict", size: held?.size ?? 0 };
      }
      const proof = proofLines.map((line) => asHash32(fromBase64(line)));
      if (
        held !== undefined &&
        !verifyConsistency(
          held.size,
          checkpoint.size,
          proof,
          held.root,
          checkpoint.root,
        )
      ) {
        return { kind: "rejected", status: 422 };
      }
      witness.held.set(checkpoint.origin, {
        size: checkpoint.size,
        root: checkpoint.root,
      });
      const signed = new Uint8Array(8);
      new DataView(signed.buffer).setBigUint64(0, COSIGNED_AT);
      const message = encoder.encode(
        `cosignature/v1\ntime ${String(COSIGNED_AT)}\n${text}`,
      );
      const signature = new Uint8Array(
        await crypto.subtle.sign(
          "Ed25519",
          signWith ?? pair.privateKey,
          message,
        ),
      );
      const encoded = toBase64(
        new Uint8Array([...id, ...signed, ...signature]),
      );
      return {
        kind: "cosigned",
        body: `${SIGNATURE_PREFIX}${name} ${encoded}\n`,
      };
    },
  };
  return witness;
}

function makeEvents(entityId: string, from: number, to: number): LedgerEvent[] {
  return Array.from({ length: to - from }, (_, i) => ({
    event_id: `ev-${String(from + i)}`,
    entity_id: entityId,
    type: "record_created",
    data: { n: from + i },
  }));
}

async function sealed(
  stub: Stub,
  entityId: string,
  from: number,
  to: number,
): Promise<void> {
  await stub.appendBatch(makeEvents(entityId, from, to), REQUEST_ID);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
}

async function initialized(): Promise<{ entityId: string; stub: Stub }> {
  const ledger = newEntity();
  await ledger.stub.init(ledger.entityId, WITNESS, REQUEST_ID);
  return ledger;
}

// runs fn on the DO's storage with the fake witnesses in place of HTTP
function withCosign<T>(
  stub: Stub,
  witnesses: readonly FakeWitness[],
  fn: (deps: CosignDeps, store: LedgerStore) => Promise<T>,
): Promise<T> {
  return runInDurableObject(stub, (_: LedgerDO, state) => {
    const store = sqlLedgerStore(state.storage);
    const byUrl = new Map(witnesses.map((w) => [w.url, w]));
    const deps: CosignDeps = {
      store,
      host: artifactsRepoHost(env.ARTIFACTS),
      witnesses,
      addCheckpoint: (url, body) => {
        const witness = byUrl.get(url);
        if (witness === undefined) throw new Error(`no witness at ${url}`);
        return witness.addCheckpoint(url, body);
      },
      author: AUTHOR,
      now: () => Date.UTC(2026, 10, 29, 12),
      sleep: () => Promise.resolve(),
    };
    return fn(deps, store);
  });
}

async function cosigFileOf(entityId: string, size: number): Promise<string> {
  using repo = await env.ARTIFACTS.get(`entity-${entityId}`);
  return await readText(repo, cosigPath(size));
}

describe("external witness cosign", () => {
  beforeAll(seedKeys);

  it("cosigns the latest checkpoint, commits the line and extends from it next time", async () => {
    const { entityId, stub } = await initialized();
    const witness = await fakeWitness("witness.example/a");
    await sealed(stub, entityId, 0, 3);

    const first = await withCosign(stub, [witness], async (deps, store) => {
      const run = await collectCosignatures(deps);
      expect(store.meta("pending_cosign")).not.toBeNull();
      const pushed = await pushPendingCosign(deps, noLog);
      expect(store.meta("head_sha")).toBe(pushed?.head.commit);
      expect(store.meta("pending_cosign")).toBeNull();
      expect(store.meta("cosigned_sizes")).toBe(`{"${witness.name}":3}`);
      return run;
    });
    expect(first).toEqual({
      size: 3,
      results: [{ witness: witness.name, oldSize: 0 }],
    });
    expect(witness.requests[0]?.startsWith("old 0\n\n")).toBe(true);

    const note = await stub.getCheckpoint(3, REQUEST_ID);
    const file = await cosigFileOf(entityId, 3);
    const cosigner = await cosignerFromVkey(witness.vkey);
    await verifyNote(
      `${note.slice(0, note.lastIndexOf("\n\n") + 1)}\n${file}`,
      [cosigner],
    );

    await sealed(stub, entityId, 3, 8);
    const second = await withCosign(stub, [witness], async (deps) => {
      const run = await collectCosignatures(deps);
      await pushPendingCosign(deps, noLog);
      return run;
    });
    expect(second?.results).toEqual([{ witness: witness.name, oldSize: 3 }]);
    expect(witness.requests[1]?.startsWith("old 3\n")).toBe(true);
    expect(await cosigFileOf(entityId, 8)).toMatch(/witness\.example\/a /);
    const status = await stub.status(REQUEST_ID);
    using repo = await env.ARTIFACTS.get(`entity-${entityId}`);
    const [head] = await repo.log({ ref: "main", limit: 1 });
    expect(head).toMatchObject({
      hash: status.head_sha,
      message: `cosign size=8 witnesses=${witness.name}`,
    });
  });

  it("asks nothing once every witness holds the latest size", async () => {
    const { entityId, stub } = await initialized();
    const witness = await fakeWitness("witness.example/idle");
    await sealed(stub, entityId, 0, 2);
    await withCosign(stub, [witness], async (deps) => {
      await collectCosignatures(deps);
      await pushPendingCosign(deps, noLog);
      expect(await collectCosignatures(deps)).toBeNull();
    });
    expect(witness.requests).toHaveLength(1);
  });

  it("retries once from the size a 409 names", async () => {
    const { entityId, stub } = await initialized();
    const witness = await fakeWitness("witness.example/conflict");
    await sealed(stub, entityId, 0, 2);
    await withCosign(stub, [witness], async (deps) => {
      await collectCosignatures(deps);
      await pushPendingCosign(deps, noLog);
    });
    await sealed(stub, entityId, 2, 5);
    const run = await withCosign(stub, [witness], async (deps, store) => {
      // lost local state: the ledger sends old 0, the witness holds 2
      store.deleteMeta("cosigned_sizes");
      return collectCosignatures(deps);
    });
    expect(run?.results).toEqual([{ witness: witness.name, oldSize: 2 }]);
    expect(witness.requests.slice(1).map((r) => r.split("\n")[0])).toEqual([
      "old 0",
      "old 2",
    ]);
  });

  it("keeps a witness's failure to itself and merges lines per size", async () => {
    const { entityId, stub } = await initialized();
    const good = await fakeWitness("witness.example/good");
    const down = await fakeWitness("witness.example/down");
    const rogue = await fakeWitness(
      "witness.example/rogue",
      (await ed25519Pair()).privateKey,
    );
    down.reject = 503;
    await sealed(stub, entityId, 0, 4);

    const run = await withCosign(
      stub,
      [good, down, rogue],
      async (deps, store) => {
        const result = await collectCosignatures(deps);
        await pushPendingCosign(deps, noLog);
        expect(store.meta("cosigned_sizes")).toBe(`{"${good.name}":4}`);
        return result;
      },
    );
    expect(run?.results.map((r) => ["error" in r, r.witness])).toEqual([
      [false, good.name],
      [true, down.name],
      [true, rogue.name],
    ]);
    const errors = run?.results.flatMap((r) => ("error" in r ? [r.error] : []));
    expect(errors).toMatchObject([
      { code: "witness_rejected" },
      { code: "invalid_signature" },
    ]);

    down.reject = null;
    await withCosign(stub, [good, down], async (deps) => {
      const next = await collectCosignatures(deps);
      expect(next?.results).toEqual([{ witness: down.name, oldSize: 0 }]);
      await pushPendingCosign(deps, noLog);
    });
    const lines = (await cosigFileOf(entityId, 4)).trimEnd().split("\n");
    expect(lines.map((line) => line.split(" ")[1])).toEqual([
      down.name,
      good.name,
    ]);
  });

  it("waits while a seal is pending and recognizes a cosign push that already landed", async () => {
    const { entityId, stub } = await initialized();
    const witness = await fakeWitness("witness.example/landed");
    await sealed(stub, entityId, 0, 2);
    await withCosign(stub, [witness], async (deps, store) => {
      store.setMeta("pending_seal", "{}");
      expect(await collectCosignatures(deps)).toBeNull();
      store.deleteMeta("pending_seal");

      await collectCosignatures(deps);
      const pending = store.meta("pending_cosign");
      const recorded = {
        sha: store.meta("head_sha"),
        tree: store.meta("head_tree"),
      };
      const landed = await pushPendingCosign(deps, noLog);
      // reply lost: roll the record back as if the push had failed
      store.setMeta("pending_cosign", pending ?? "");
      store.setMeta("head_sha", recorded.sha ?? "");
      store.setMeta("head_tree", recorded.tree ?? "");
      const retried = await pushPendingCosign(deps, noLog);
      expect(retried?.head).toEqual(landed?.head);
      expect(store.meta("head_sha")).toBe(landed?.head.commit);
    });
  });

  it("ML-DSA-44 cosignatures verify in workerd", async () => {
    for (const { vkey, line } of cosignatureVectors.cosigners) {
      const cosigner = await cosignerFromVkey(vkey);
      await verifyNote(`${cosignatureVectors.checkpoint}\n${line}`, [cosigner]);
    }
  });
});

async function ed25519Pair(): Promise<CryptoKeyPair> {
  const pair = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in pair)) throw new Error("Ed25519 must give a key pair");
  return pair;
}
