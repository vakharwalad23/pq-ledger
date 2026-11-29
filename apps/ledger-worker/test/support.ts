import { adminSecretsStore, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import signedNoteVectors from "../../../testdata/vectors/signed-note.json";
import { artifactsRepoHost } from "../src/adapters/artifacts-repo.ts";
import { sqlLedgerStore } from "../src/adapters/sql-store.ts";
import { LEDGER_BOT_NAME } from "../src/core/repo-files.ts";
import { parseSigningKeys } from "../src/core/signing-keys.ts";
import { testKeys } from "../src/core/test-keys.ts";
import type { LedgerDO } from "../src/ledger-do.ts";
import type { PushLog } from "../src/service/git-push.ts";
import { provisionLedger } from "../src/service/provision.ts";

export const REQUEST_ID = "test-request";
export const ORIGIN_PREFIX = "example.com/ledger/v1/";
export const AUTHOR = { name: LEDGER_BOT_NAME, email: "ledger@example.com" };
export const WITNESS = "witness@example.com";
export const NOW = Date.UTC(2026, 10, 29);
export const WITNESS_SCHEDULE = { hour: 9, timeZone: "UTC" };
export const keys = testKeys(signedNoteVectors.jwk);
export const noLog: PushLog = () => undefined;
export const loadKeys = () =>
  parseSigningKeys(keys.keyName, keys.manifestJson, keys.privateJwks);

export type Stub = DurableObjectStub<LedgerDO>;

export function newEntity(): { entityId: string; stub: Stub } {
  const entityId = `t-${crypto.randomUUID()}`;
  return { entityId, stub: env.LEDGER.getByName(entityId) };
}

export function provisionIn(
  stub: Stub,
  entityId: string,
  witnessEmail = WITNESS,
) {
  return runInDurableObject(stub, (_: LedgerDO, state) =>
    provisionLedger(
      {
        store: sqlLedgerStore(state.storage),
        host: artifactsRepoHost(env.ARTIFACTS),
        loadKeys,
        originPrefix: ORIGIN_PREFIX,
        author: AUTHOR,
        witnessSchedule: WITNESS_SCHEDULE,
        now: () => NOW,
        sleep: () => Promise.resolve(),
      },
      entityId,
      witnessEmail,
      noLog,
    ),
  );
}

export async function readText(
  repo: ArtifactsRepo,
  path: string,
): Promise<string> {
  const blob = await repo.readFile({ ref: "main", path });
  if (blob === null) throw new Error(`missing ${path}`);
  return blob.text();
}

// RpcPromise is a pipelining proxy: wrap it so expect() does not start calls whose rejections go unhandled
export function expectRejection(
  call: Promise<unknown>,
  code: string,
): Promise<void> {
  return expect(Promise.resolve(call)).rejects.toMatchObject({ code });
}

// DO-level calls read keys from Secrets Store; the vector keys match KEY_NAME set in vitest.config.ts
export async function seedKeys(): Promise<void> {
  const [mldsa = "", ed25519 = ""] = keys.privateJwks;
  const secrets = [
    [env.KEYS_JSON, keys.manifestJson],
    [env.MLDSA_PRIVATE_KEY, mldsa],
    [env.ED25519_PRIVATE_KEY, ed25519],
  ] as const;
  for (const [binding, value] of secrets) {
    await adminSecretsStore(binding).create(value);
  }
}
