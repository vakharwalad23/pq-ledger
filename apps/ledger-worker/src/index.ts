export { LedgerDO } from "./ledger-do.ts";

const NOT_FOUND = 404;

export default {
  fetch(): Response {
    return Response.json({ error: "not_found" }, { status: NOT_FOUND });
  },
} satisfies ExportedHandler<Env>;
