import {
  type ConsistencyProof,
  type InclusionProof,
  type Receipt,
  isKeysManifest,
} from "@pq-ledger/crypto-ts";
import { ADMIN_LEDGER_ID, isEntityId } from "../core/entity.ts";
import { checkEnvelope } from "../core/envelope.ts";
import { LedgerError, describeError } from "../core/errors.ts";
import type { LedgerEvent } from "../core/event.ts";
import { verifyInstructions } from "../core/verify-text.ts";
import { log } from "../logger.ts";
import type { LedgerStatus } from "../service/ledger.ts";
import type { InitResult } from "../service/provision.ts";
import {
  DEFAULT_AUDIT_TOKEN_TTL_S,
  type TokenDeps,
  issueAuditToken,
  listAuditTokens,
  revokeAuditToken,
} from "../service/tokens.ts";
import { type AuthFailure, checkAdminToken, checkHmac } from "./auth.ts";
import { type HttpErrorCode, errorResponse } from "./errors.ts";

const COMPONENT = "worker" as const;
const TOKENS_COMPONENT = "tokens" as const;
// one shared ADMIN_TOKEN, so every admin action has the same actor
const ADMIN_ACTOR = "admin";
const MAX_BODY_BYTES = 1_048_576;
const REQUEST_ID_HEADER = "X-Request-Id";
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const UINT_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const API_PREFIX = ["", "v1", "entities"] as const;
const VERIFY_PATH = "/verify";
const KEYS_PATH = "/.well-known/ledger-keys.json";
const PARAM_ROUTE_SUFFIX = "/:param";
const NO_STORE = "no-store";
const PUBLIC_CACHE = "public, max-age=300";

// LedgerDO RPC surface the API uses; the DO stub satisfies it
export interface LedgerApi {
  init(
    entityId: string,
    witnessEmail: string,
    requestId: string,
  ): Promise<InitResult>;
  append(event: LedgerEvent, requestId: string): Promise<Receipt>;
  appendBatch(
    events: readonly LedgerEvent[],
    requestId: string,
  ): Promise<Receipt[]>;
  getReceipt(seq: number, requestId: string): Promise<Receipt>;
  getCheckpoint(size: number | null, requestId: string): Promise<string>;
  getInclusionProof(
    seq: number,
    size: number,
    requestId: string,
  ): Promise<InclusionProof>;
  getConsistencyProof(
    oldSize: number,
    newSize: number,
    requestId: string,
  ): Promise<ConsistencyProof>;
  setWitnessEmail(email: string, requestId: string): Promise<void>;
  resendWitness(requestId: string): Promise<{ size: number }>;
  status(requestId: string): Promise<LedgerStatus>;
}

export interface ApiDeps {
  readonly ledger: (entityId: string) => LedgerApi;
  readonly tokens: TokenDeps;
  // secrets are read per request, never cached
  readonly hmacSecret: () => Promise<string>;
  readonly adminToken: () => Promise<string>;
  readonly keysJson: () => Promise<string>;
  // false: over the per-entity rate limit
  readonly withinRateLimit: (entityId: string) => Promise<boolean>;
  readonly eventTypes: ReadonlySet<string>;
  readonly maxBatch: number;
  readonly now: () => number;
}

interface RouteContext {
  readonly deps: ApiDeps;
  readonly ledger: LedgerApi;
  readonly entityId: string;
  // the last path segment of receipts/:seq and audit-tokens/:token_id
  readonly param: string;
  readonly query: URLSearchParams;
  readonly body: Uint8Array;
  readonly requestId: string;
}

interface Route {
  readonly auth: "backend" | "admin";
  readonly run: (ctx: RouteContext) => Promise<Response>;
}

type MethodRoutes = Readonly<Partial<Record<string, Route>>>;

const backend = (run: Route["run"]): Route => ({ auth: "backend", run });
const admin = (run: Route["run"]): Route => ({ auth: "admin", run });

// key: path after /v1/entities/:id/; a trailing /:param matches any one segment
const ROUTES: Readonly<Record<string, MethodRoutes>> = {
  init: {
    POST: backend(async (c) =>
      Response.json(
        await c.ledger.init(
          c.entityId,
          stringField(parseJson(c.body), "witness_email"),
          c.requestId,
        ),
      ),
    ),
  },
  events: {
    POST: backend(async (c) =>
      Response.json(
        await c.ledger.append(
          checkEnvelope(parseJson(c.body), c.entityId, c.deps.eventTypes),
          c.requestId,
        ),
      ),
    ),
  },
  "events:batch": {
    POST: backend(async (c) => {
      const events = batchEvents(c).map((event) =>
        checkEnvelope(event, c.entityId, c.deps.eventTypes),
      );
      const receipts = await c.ledger.appendBatch(events, c.requestId);
      return Response.json({ receipts });
    }),
  },
  [`receipts${PARAM_ROUTE_SUFFIX}`]: {
    GET: backend(async (c) =>
      Response.json(
        await c.ledger.getReceipt(parseUint("seq", c.param), c.requestId),
      ),
    ),
  },
  checkpoint: {
    GET: backend(async (c) => {
      const size = c.query.get("size");
      const note = await c.ledger.getCheckpoint(
        size === null ? null : parseUint("size", size),
        c.requestId,
      );
      return new Response(note, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }),
  },
  "proof/inclusion": {
    GET: backend(async (c) =>
      Response.json(
        await c.ledger.getInclusionProof(
          queryUint(c.query, "seq"),
          queryUint(c.query, "size"),
          c.requestId,
        ),
      ),
    ),
  },
  "proof/consistency": {
    GET: backend(async (c) =>
      Response.json(
        await c.ledger.getConsistencyProof(
          queryUint(c.query, "old"),
          queryUint(c.query, "new"),
          c.requestId,
        ),
      ),
    ),
  },
  witness: {
    PUT: backend(async (c) => {
      await c.ledger.setWitnessEmail(
        stringField(parseJson(c.body), "email"),
        c.requestId,
      );
      return new Response(null, { status: 204 });
    }),
  },
  "witness:resend": {
    POST: backend(async (c) =>
      Response.json(await c.ledger.resendWitness(c.requestId)),
    ),
  },
  "audit-token": {
    POST: admin(async (c) => {
      const ttl = ttlField(parseJson(c.body));
      const token = await issueAuditToken(
        c.deps.tokens,
        c.entityId,
        ttl,
        ADMIN_ACTOR,
        c.requestId,
      );
      log("info", "token_issued", {
        component: TOKENS_COMPONENT,
        request_id: c.requestId,
        entity_id: c.entityId,
        scope: "read",
        token_id: token.token_id,
        ttl,
        actor: ADMIN_ACTOR,
      });
      return Response.json(token);
    }),
  },
  "audit-tokens": {
    GET: admin(async (c) =>
      Response.json({
        tokens: await listAuditTokens(c.deps.tokens, c.entityId),
      }),
    ),
  },
  [`audit-tokens${PARAM_ROUTE_SUFFIX}`]: {
    DELETE: admin(async (c) => {
      await revokeAuditToken(
        c.deps.tokens,
        c.entityId,
        c.param,
        ADMIN_ACTOR,
        c.requestId,
      );
      log("info", "token_revoked", {
        component: TOKENS_COMPONENT,
        request_id: c.requestId,
        entity_id: c.entityId,
        token_id: c.param,
        actor: ADMIN_ACTOR,
      });
      return new Response(null, { status: 204 });
    }),
  },
  status: {
    GET: admin(async (c) => Response.json(await c.ledger.status(c.requestId))),
  },
};

// config errors surface here too, so every failure gets a JSON body and a request_out log
export async function handleRequest(
  request: Request,
  loadDeps: () => ApiDeps,
): Promise<Response> {
  const started = Date.now();
  const requestId = requestIdOf(request);
  const url = new URL(request.url);
  const path = splitEntityPath(url.pathname);
  log("info", "request_in", {
    component: COMPONENT,
    request_id: requestId,
    method: request.method,
    path: url.pathname,
    entity_id: path?.entityId,
  });
  let response: Response;
  let failure: ReturnType<typeof describeError> | null = null;
  try {
    response = await dispatch(request, url, loadDeps(), requestId);
  } catch (err) {
    failure = describeError(err);
    response = errorResponse(failure.error_code, failure.error, requestId);
  }
  response.headers.set(REQUEST_ID_HEADER, requestId);
  if (!response.headers.has("Cache-Control")) {
    response.headers.set("Cache-Control", NO_STORE);
  }
  log(response.status >= 500 ? "error" : "info", "request_out", {
    component: COMPONENT,
    request_id: requestId,
    status: response.status,
    duration_ms: Date.now() - started,
    ...failure,
  });
  return response;
}

async function dispatch(
  request: Request,
  url: URL,
  deps: ApiDeps,
  requestId: string,
): Promise<Response> {
  if (url.pathname === VERIFY_PATH || url.pathname === KEYS_PATH) {
    if (request.method !== "GET") return methodNotAllowed(["GET"], requestId);
    return url.pathname === VERIFY_PATH
      ? verifyPage(url)
      : await keysManifest(deps);
  }
  const path = splitEntityPath(url.pathname);
  const methods = path === null ? undefined : matchRoute(path.rest);
  if (path === null || methods === undefined) {
    return httpError("not_found", "no such route", requestId);
  }
  const route = own(methods.routes, request.method);
  if (route === undefined) {
    return methodNotAllowed(Object.keys(methods.routes), requestId);
  }
  const { entityId } = path;
  if (!isEntityId(entityId)) {
    throw new LedgerError(
      "invalid_entity_id",
      "entity_id must be letters, digits, '.', '_' or '-'",
    );
  }
  if (route.auth === "backend" && entityId === ADMIN_LEDGER_ID) {
    throw new LedgerError("invalid_entity_id", "entity_id is reserved");
  }
  const body = await readBody(request);
  if (body === null) {
    return httpError("payload_too_large", "body over 1 MiB", requestId);
  }
  const failure = await authenticate(route, request, url, body, deps);
  if (failure !== null) {
    log("warn", "auth_fail", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: entityId,
      reason: failure,
    });
    return httpError("unauthorized", "authentication failed", requestId);
  }
  if (route.auth === "backend" && !(await deps.withinRateLimit(entityId))) {
    return httpError("rate_limited", "too many requests", requestId);
  }
  return route.run({
    deps,
    ledger: deps.ledger(entityId),
    entityId,
    param: methods.param,
    query: url.searchParams,
    body,
    requestId,
  });
}

async function authenticate(
  route: Route,
  request: Request,
  url: URL,
  body: Uint8Array,
  deps: ApiDeps,
): Promise<AuthFailure | null> {
  if (route.auth === "admin") {
    return checkAdminToken(
      await deps.adminToken(),
      request.headers.get("Authorization"),
    );
  }
  return checkHmac(
    await deps.hmacSecret(),
    {
      method: request.method,
      target: url.pathname + url.search,
      headers: request.headers,
      body,
    },
    deps.now(),
  );
}

function splitEntityPath(
  pathname: string,
): { entityId: string; rest: readonly string[] } | null {
  const segments = pathname.split("/");
  const isApi = API_PREFIX.every((part, i) => segments[i] === part);
  const entityId = segments[API_PREFIX.length];
  if (!isApi || entityId === undefined || entityId === "") return null;
  return { entityId, rest: segments.slice(API_PREFIX.length + 1) };
}

function matchRoute(
  rest: readonly string[],
): { routes: MethodRoutes; param: string } | undefined {
  const exact = own(ROUTES, rest.join("/"));
  if (exact !== undefined) return { routes: exact, param: "" };
  const [head, param, ...extra] = rest;
  if (head === undefined || param === undefined || param === "") return;
  if (extra.length > 0) return;
  const routes = own(ROUTES, `${head}${PARAM_ROUTE_SUFFIX}`);
  return routes === undefined ? undefined : { routes, param };
}

// path segments and methods are client input; never resolve them through the prototype
function own<T>(
  record: Readonly<Partial<Record<string, T>>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

// null: over MAX_BODY_BYTES
async function readBody(request: Request): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MAX_BODY_BYTES) return null;
  const body = new Uint8Array(await request.arrayBuffer());
  return body.length > MAX_BODY_BYTES ? null : body;
}

function verifyPage(url: URL): Response {
  return new Response(verifyInstructions(`${url.origin}${KEYS_PATH}`), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": PUBLIC_CACHE,
    },
  });
}

async function keysManifest(deps: ApiDeps): Promise<Response> {
  const manifest: unknown = JSON.parse(await deps.keysJson());
  if (!isKeysManifest(manifest)) {
    throw new LedgerError("invalid_config", "KEYS_JSON is not a keys.json");
  }
  return Response.json(manifest, {
    headers: { "Cache-Control": PUBLIC_CACHE },
  });
}

// empty body reads as {}, so routes with only optional fields accept no body
function parseJson(body: Uint8Array): unknown {
  if (body.length === 0) return {};
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch (cause) {
    throw new LedgerError("invalid_request", "body is not JSON", { cause });
  }
}

function field(value: unknown, name: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LedgerError("invalid_request", "body must be a JSON object");
  }
  return (value as Readonly<Record<string, unknown>>)[name];
}

function stringField(value: unknown, name: string): string {
  const found = field(value, name);
  if (typeof found !== "string") {
    throw new LedgerError("invalid_request", `${name} must be a string`);
  }
  return found;
}

function ttlField(value: unknown): number {
  const ttl = field(value, "ttl");
  if (ttl === undefined) return DEFAULT_AUDIT_TOKEN_TTL_S;
  if (typeof ttl !== "number") {
    throw new LedgerError("invalid_request", "ttl must be a number");
  }
  return ttl;
}

function batchEvents(c: RouteContext): readonly unknown[] {
  const events = field(parseJson(c.body), "events");
  if (
    !Array.isArray(events) ||
    events.length === 0 ||
    events.length > c.deps.maxBatch
  ) {
    throw new LedgerError(
      "invalid_request",
      `events must be an array of 1-${String(c.deps.maxBatch)} events`,
    );
  }
  return events;
}

function queryUint(query: URLSearchParams, name: string): number {
  const value = query.get(name);
  if (value === null) {
    throw new LedgerError("invalid_request", `missing ${name}`);
  }
  return parseUint(name, value);
}

function parseUint(name: string, value: string): number {
  const parsed = Number(value);
  if (!UINT_PATTERN.test(value) || !Number.isSafeInteger(parsed)) {
    throw new LedgerError(
      "invalid_request",
      `${name} must be a non-negative integer`,
    );
  }
  return parsed;
}

function requestIdOf(request: Request): string {
  const given = request.headers.get(REQUEST_ID_HEADER);
  return given !== null && REQUEST_ID_PATTERN.test(given)
    ? given
    : crypto.randomUUID();
}

function httpError(
  code: HttpErrorCode,
  message: string,
  requestId: string,
): Response {
  return errorResponse(code, message, requestId);
}

function methodNotAllowed(
  allowed: readonly string[],
  requestId: string,
): Response {
  const response = httpError(
    "method_not_allowed",
    `allowed: ${allowed.join(", ")}`,
    requestId,
  );
  response.headers.set("Allow", allowed.join(", "));
  return response;
}
