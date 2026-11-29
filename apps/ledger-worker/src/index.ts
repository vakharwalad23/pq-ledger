import { artifactsRepoTokens } from "./adapters/artifacts-repo.ts";
import { parseEventTypes, parsePositiveInt } from "./config.ts";
import { ADMIN_LEDGER_ID, checkWitnessEmail } from "./core/entity.ts";
import { type ApiDeps, handleRequest } from "./http/router.ts";

export { LedgerDO } from "./ledger-do.ts";

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, () => apiDeps(env));
  },
} satisfies ExportedHandler<Env>;

function apiDeps(env: Env): ApiDeps {
  const now = (): number => Date.now();
  return {
    ledger: (entityId) => env.LEDGER.getByName(entityId),
    tokens: {
      repoTokens: artifactsRepoTokens(env.ARTIFACTS),
      adminLedger: env.LEDGER.getByName(ADMIN_LEDGER_ID),
      adminWitnessEmail: checkWitnessEmail(env.ADMIN_WITNESS_EMAIL),
      now,
    },
    hmacSecret: () => env.API_HMAC_SECRET.get(),
    adminToken: () => env.ADMIN_TOKEN.get(),
    keysJson: () => env.KEYS_JSON.get(),
    withinRateLimit: async (entityId) =>
      (await env.ENTITY_RATE_LIMIT.limit({ key: entityId })).success,
    eventTypes: parseEventTypes(env.EVENT_TYPES),
    maxBatch: parsePositiveInt("MAX_BATCH", env.MAX_BATCH),
    now,
  };
}
