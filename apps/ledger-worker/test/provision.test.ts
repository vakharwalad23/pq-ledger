import {
  type KeysManifest,
  parseCheckpoint,
  verifyNote,
} from "@pq-ledger/crypto-ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { artifactsRepoHost } from "../src/adapters/artifacts-repo.ts";
import { commitObject } from "../src/core/git-objects.ts";
import { MAIN_REF } from "../src/core/repo-files.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import {
  AUTHOR,
  NOW,
  ORIGIN_PREFIX,
  REQUEST_ID,
  type Stub,
  WITNESS,
  expectRejection,
  keys,
  loadKeys,
  newEntity,
  provisionIn,
  readText,
} from "./support.ts";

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
