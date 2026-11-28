export { LedgerDO } from "./ledger-do.ts";

const NOT_FOUND = 404;
const UNAUTHORIZED = 401;
const BAD_REQUEST = 400;
const SERVER_ERROR = 500;
const REPO_NAME = /^spike-[a-z0-9-]{1,40}$/;
const encoder = new TextEncoder();

async function isAdmin(request: Request, env: Env): Promise<boolean> {
  const expected = encoder.encode(`Bearer ${await env.ADMIN_TOKEN.get()}`);
  const given = encoder.encode(request.headers.get("Authorization") ?? "");
  return (
    expected.length === given.length &&
    crypto.subtle.timingSafeEqual(expected, given)
  );
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/__spike/push") {
      return Response.json({ error: "not_found" }, { status: NOT_FOUND });
    }
    if (!(await isAdmin(request, env))) {
      return Response.json({ error: "unauthorized" }, { status: UNAUTHORIZED });
    }
    const name = url.searchParams.get("repo") ?? "";
    if (!REPO_NAME.test(name)) {
      return Response.json({ error: "bad_repo" }, { status: BAD_REQUEST });
    }
    try {
      const stub = env.LEDGER.get(env.LEDGER.idFromName(name));
      return new Response(await stub.spikePush(name), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : "unknown" },
        { status: SERVER_ERROR },
      );
    }
  },
} satisfies ExportedHandler<Env>;
