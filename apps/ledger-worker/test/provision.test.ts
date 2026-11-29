import {
  type KeysManifest,
  parseCheckpoint,
  verifyNote,
} from "@pq-ledger/crypto-ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import signedNoteVectors from "../../../testdata/vectors/signed-note.json";
import { artifactsRepoHost } from "../src/adapters/artifacts-repo.ts";
import { sqlLedgerStore } from "../src/adapters/sql-store.ts";
import { commitObject } from "../src/core/git-objects.ts";
import { LEDGER_BOT_NAME, MAIN_REF } from "../src/core/repo-files.ts";
import { parseSigningKeys } from "../src/core/signing-keys.ts";
import { testKeys } from "../src/core/test-keys.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import type { PushLog } from "../src/service/git-push.ts";
import { provisionLedger } from "../src/service/provision.ts";

const REQUEST_ID = "test-request";
const ORIGIN_PREFIX = "example.com/ledger/v1/";
const AUTHOR = { name: LEDGER_BOT_NAME, email: "ledger@example.com" };
const WITNESS = "witness@example.com";
const NOW = Date.UTC(2026, 10, 29);
const keys = testKeys(signedNoteVectors.jwk);
const noLog: PushLog = () => undefined;
const loadKeys = () =>
  parseSigningKeys(keys.keyName, keys.manifestJson, keys.privateJwks);

type Stub = DurableObjectStub<LedgerDO>;

interface SecretAdmin {
  create(value: string): Promise<string>;
}

// miniflare's local secret exposes this admin method; it is not on the binding type
const SECRET_ADMIN_METHOD = "SecretsStoreSecret::admin_api";

async function seedSecret(
  binding: SecretsStoreSecret,
  value: string,
): Promise<void> {
  const methods = binding as unknown as Record<
    string,
    () => Promise<SecretAdmin>
  >;
  const admin = methods[SECRET_ADMIN_METHOD];
  if (admin === undefined) throw new Error("no local secrets admin api");
  await (await admin()).create(value);
}

function newEntity(): { entityId: string; stub: Stub } {
  const entityId = `t-${crypto.randomUUID()}`;
  return { entityId, stub: env.LEDGER.getByName(entityId) };
}

function provisionIn(stub: Stub, entityId: string, witnessEmail = WITNESS) {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    provisionLedger(
      {
        store: sqlLedgerStore(state.storage),
        host: artifactsRepoHost(env.ARTIFACTS),
        loadKeys,
        originPrefix: ORIGIN_PREFIX,
        author: AUTHOR,
        now: () => NOW,
        sleep: () => Promise.resolve(),
      },
      entityId,
      witnessEmail,
      noLog,
    ),
  );
}

function storedMeta(stub: Stub): Promise<Record<string, string>> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<{ key: string; value: string }>("SELECT key, value FROM meta")
        .toArray()
        .map(({ key, value }) => [key, value]),
    ),
  );
}

function storedCheckpoints(
  stub: Stub,
): Promise<{ size: number; commit_sha: string; note: string }[]> {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    state.storage.sql
      .exec<{ size: number; commit_sha: string; note: string }>(
        "SELECT size, commit_sha, note FROM checkpoints ORDER BY size",
      )
      .toArray(),
  );
}

async function readText(repo: ArtifactsRepo, path: string): Promise<string> {
  const blob = await repo.readFile({ ref: "main", path });
  if (blob === null) throw new Error(`missing ${path}`);
  return blob.text();
}

function expectRejection(call: Promise<unknown>, code: string): Promise<void> {
  return expect(Promise.resolve(call)).rejects.toMatchObject({ code });
}

describe("provisionLedger", () => {
  it("creates the repo with one signed root commit and records it", async () => {
    const { entityId, stub } = newEntity();
    const { info, outcome } = await provisionIn(stub, entityId);
    expect(outcome).toBe("created");
    expect(info).toMatchObject({ repo: `entity-${entityId}`, size: 0 });

    using repo = await env.ARTIFACTS.get(info.repo);
    const log = await repo.log({ ref: "main" });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      hash: info.head_sha,
      parents: [],
      author: AUTHOR,
      committedAt: NOW / 1000,
    });

    const note = await readText(repo, "checkpoints/0");
    expect(await readText(repo, "checkpoints/latest")).toBe(note);
    const { verifiers } = await loadKeys();
    const { text, verified } = await verifyNote(note, verifiers);
    expect(verified).toHaveLength(2);
    expect(parseCheckpoint(text)).toMatchObject({
      origin: `${ORIGIN_PREFIX}${entityId}`,
      size: 0,
    });
    const manifest = JSON.parse(
      await readText(repo, "keys/keys.json"),
    ) as KeysManifest;
    expect(manifest).toEqual(keys.manifest);
    expect(await readText(repo, "keys/ledger-mldsa65.pub")).toBe(
      `${keys.manifest.keys[0]?.vkey ?? ""}\n`,
    );
    expect(await readText(repo, "README.md")).toContain(entityId);

    expect(await storedMeta(stub)).toEqual({
      entity_id: entityId,
      repo_name: info.repo,
      head_sha: info.head_sha,
      head_tree: log[0]?.treeHash,
      witness_email: WITNESS,
    });
    expect(await storedCheckpoints(stub)).toEqual([
      { size: 0, commit_sha: info.head_sha, note },
    ]);
  });

  it("reuses the recorded repo and only updates the witness email", async () => {
    const { entityId, stub } = newEntity();
    const first = await provisionIn(stub, entityId);
    const again = await provisionIn(stub, entityId, "new@example.com");
    expect(again).toEqual({ info: first.info, outcome: "existing" });
    using repo = await env.ARTIFACTS.get(first.info.repo);
    expect(await repo.log({ ref: "main" })).toHaveLength(1);
    expect((await storedMeta(stub)).witness_email).toBe("new@example.com");
  });

  it("adopts an initial commit pushed before a crash", async () => {
    const { entityId, stub } = newEntity();
    const first = await provisionIn(stub, entityId);
    const fresh = env.LEDGER.getByName(`${entityId}-retry`);
    const adopted = await provisionIn(fresh, entityId);
    expect(adopted).toEqual({ info: first.info, outcome: "recovered" });
    expect(await storedCheckpoints(fresh)).toEqual(
      await storedCheckpoints(stub),
    );
  });

  it("pushes the initial commit into an existing empty repo", async () => {
    const { entityId, stub } = newEntity();
    await env.ARTIFACTS.create(`entity-${entityId}`);
    const { outcome } = await provisionIn(stub, entityId);
    expect(outcome).toBe("created");
  });

  it("refuses a repo with history it never recorded", async () => {
    const { entityId, stub } = newEntity();
    const { info } = await provisionIn(stub, entityId);
    using repo = await artifactsRepoHost(env.ARTIFACTS).open(info.repo, "");
    const head = await repo.head();
    if (head === null) throw new Error("missing head");
    const next = commitObject({
      tree: head.tree,
      parents: [head.commit],
      author: AUTHOR,
      timestamp: NOW / 1000,
      message: "foreign",
    });
    expect(
      await repo.push(
        { ref: MAIN_REF, oldOid: head.commit, newOid: next.oid },
        [next],
      ),
    ).toEqual({ ok: true });
    const fresh = env.LEDGER.getByName(`${entityId}-retry`);
    await expectRejection(provisionIn(fresh, entityId), "corrupt_state");
  });

  it("rejects another entity's ledger and bad input before any repo call", async () => {
    const { entityId, stub } = newEntity();
    await stub.append(
      { event_id: "ev-0", entity_id: entityId, type: "t" },
      REQUEST_ID,
    );
    await expectRejection(provisionIn(stub, "other"), "entity_mismatch");
    await expectRejection(provisionIn(stub, "a b"), "invalid_entity_id");
    await expectRejection(provisionIn(stub, entityId, "nope"), "invalid_email");
    await expectRejection(env.ARTIFACTS.get(`entity-${entityId}`), "NOT_FOUND");
  });
});

describe("LedgerDO.init", () => {
  beforeAll(async () => {
    const [mldsa = "", ed25519 = ""] = keys.privateJwks;
    await seedSecret(env.KEYS_JSON, keys.manifestJson);
    await seedSecret(env.MLDSA_PRIVATE_KEY, mldsa);
    await seedSecret(env.ED25519_PRIVATE_KEY, ed25519);
  });

  it("provisions over RPC with keys read from Secrets Store", async () => {
    const { entityId, stub } = newEntity();
    const info = await stub.init(entityId, WITNESS, REQUEST_ID);
    expect(info).toMatchObject({ repo: `entity-${entityId}`, size: 0 });
    using repo = await env.ARTIFACTS.get(info.repo);
    const log = await repo.log({ ref: "main" });
    expect(log.map(({ hash }) => hash)).toEqual([info.head_sha]);
    expect(log[0]?.author.email).toBe(env.GIT_AUTHOR_EMAIL);
    expect(await stub.init(entityId, WITNESS, REQUEST_ID)).toEqual(info);
  });
});
