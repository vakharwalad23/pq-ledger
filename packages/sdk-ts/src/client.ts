import {
  type InclusionProof,
  type InitResult,
  type JsonValue,
  type Receipt,
  dataHash,
} from "@pq-ledger/crypto-ts";
import { LedgerClientError } from "./errors.ts";
import {
  isErrorBody,
  isInclusionProof,
  isInitResult,
  isReceipt,
  isReceiptList,
} from "./responses.ts";
import { SIG_HEADER, TS_HEADER, signRequest } from "./sign.ts";

export type PayloadMode = "full" | "hash_only";

export interface LedgerEvent {
  // idempotency key: resending it with other content returns event_id_conflict
  readonly event_id: string;
  readonly type: string;
  // unix milliseconds
  readonly ts: number;
  // defaults to the entityId argument
  readonly entity_id?: string;
  readonly actor?: string;
  readonly ip?: string;
  readonly device?: string;
  readonly data?: JsonValue;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface LedgerClientOptions {
  readonly baseUrl: string;
  readonly hmacSecret: string;
  readonly payloadMode?: PayloadMode;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
  // e.g. a Workers service binding, or a test stub
  readonly fetch?: Fetch;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_TIMEOUT_MS = 10_000;
const BACKOFF_BASE_MS = 200;
const MS_PER_S = 1000;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR_MIN = 500;
const REQUEST_ID_HEADER = "X-Request-Id";
const HASH_ONLY_FIELD = "sha256";

export class LedgerClient {
  readonly #baseUrl: string;
  readonly #secret: string;
  readonly #payloadMode: PayloadMode;
  readonly #maxAttempts: number;
  readonly #timeoutMs: number;
  readonly #fetch: Fetch;

  constructor(options: LedgerClientOptions) {
    if (!URL.canParse(options.baseUrl))
      throw invalidConfig("baseUrl is not a URL");
    if (options.hmacSecret === "") throw invalidConfig("hmacSecret is empty");
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#secret = options.hmacSecret;
    this.#payloadMode = options.payloadMode ?? "full";
    this.#maxAttempts = positiveInt(
      "maxAttempts",
      options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    );
    this.#timeoutMs = positiveInt(
      "timeoutMs",
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
  }

  // idempotent: a second call updates the witness email
  init(entityId: string, witnessEmail: string): Promise<InitResult> {
    return this.#json(
      "POST",
      `${entityPath(entityId)}/init`,
      { witness_email: witnessEmail },
      isInitResult,
    );
  }

  append(entityId: string, event: LedgerEvent): Promise<Receipt> {
    return this.#json(
      "POST",
      `${entityPath(entityId)}/events`,
      this.#envelope(entityId, event),
      isReceipt,
    );
  }

  // atomic on the server: all events get receipts or none are stored
  async appendBatch(
    entityId: string,
    events: readonly LedgerEvent[],
  ): Promise<Receipt[]> {
    const body = await this.#json(
      "POST",
      `${entityPath(entityId)}/events:batch`,
      { events: events.map((event) => this.#envelope(entityId, event)) },
      isReceiptList,
    );
    return [...body.receipts];
  }

  // latest signed note, as text
  async getCheckpoint(entityId: string): Promise<string> {
    const response = await this.#request(
      "GET",
      `${entityPath(entityId)}/checkpoint`,
      undefined,
      crypto.randomUUID(),
    );
    return response.text();
  }

  getInclusionProof(
    entityId: string,
    seq: number,
    size: number,
  ): Promise<InclusionProof> {
    const query = new URLSearchParams({ seq: String(seq), size: String(size) });
    return this.#json(
      "GET",
      `${entityPath(entityId)}/proof/inclusion?${query.toString()}`,
      undefined,
      isInclusionProof,
    );
  }

  #envelope(entityId: string, event: LedgerEvent): LedgerEvent {
    const envelope = { ...event, entity_id: event.entity_id ?? entityId };
    if (this.#payloadMode === "hash_only" && event.data !== undefined) {
      return { ...envelope, data: { [HASH_ONLY_FIELD]: dataHash(event.data) } };
    }
    return envelope;
  }

  async #json<T>(
    method: string,
    path: string,
    body: unknown,
    guard: (value: unknown) => value is T,
  ): Promise<T> {
    const requestId = crypto.randomUUID();
    const response = await this.#request(method, path, body, requestId);
    const value: unknown = await response.json().catch(() => undefined);
    if (!guard(value)) {
      throw new LedgerClientError(
        "unexpected_response",
        `unexpected response body for ${method} ${path}`,
        response.status,
        requestId,
      );
    }
    return value;
  }

  // same body and request id on every attempt, so the server dedupes on event_id and logs correlate
  async #request(
    method: string,
    path: string,
    body: unknown,
    requestId: string,
  ): Promise<Response> {
    const url = new URL(`${this.#baseUrl}${path}`);
    const text = body === undefined ? "" : JSON.stringify(body);
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= this.#maxAttempts;
      let response: Response;
      try {
        response = await this.#send(url, method, text, requestId);
      } catch (err) {
        if (last) {
          throw new LedgerClientError(
            "network_error",
            err instanceof Error ? err.message : String(err),
            null,
            requestId,
            { cause: err },
          );
        }
        await backoff(attempt);
        continue;
      }
      if (response.ok) return response;
      if (last || !isRetryable(response.status)) {
        throw await responseError(response, requestId);
      }
      await response.body?.cancel();
      await backoff(attempt);
    }
  }

  // re-signed per attempt: a fresh timestamp keeps late retries inside the 300 s window
  async #send(
    url: URL,
    method: string,
    text: string,
    requestId: string,
  ): Promise<Response> {
    const ts = String(Math.floor(Date.now() / MS_PER_S));
    const target = `${url.pathname}${url.search}`;
    const sig = await signRequest(this.#secret, ts, method, target, text);
    const headers: Record<string, string> = {
      [TS_HEADER]: ts,
      [SIG_HEADER]: sig,
      [REQUEST_ID_HEADER]: requestId,
    };
    if (text !== "") headers["Content-Type"] = "application/json";
    return this.#fetch(url.toString(), {
      method,
      headers,
      signal: AbortSignal.timeout(this.#timeoutMs),
      ...(text === "" ? {} : { body: text }),
    });
  }
}

function entityPath(entityId: string): string {
  return `/v1/entities/${encodeURIComponent(entityId)}`;
}

function isRetryable(status: number): boolean {
  return status === TOO_MANY_REQUESTS || status >= SERVER_ERROR_MIN;
}

// full jitter spreads retries from many clients hitting the same rate limit
function backoff(attempt: number): Promise<void> {
  const ms = Math.random() * BACKOFF_BASE_MS * 2 ** (attempt - 1);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function responseError(
  response: Response,
  requestId: string,
): Promise<LedgerClientError> {
  const body: unknown = await response.json().catch(() => undefined);
  if (isErrorBody(body)) {
    return new LedgerClientError(
      body.error,
      body.message ?? body.error,
      response.status,
      requestId,
    );
  }
  return new LedgerClientError(
    "unexpected_response",
    `HTTP ${String(response.status)} without an error body`,
    response.status,
    requestId,
  );
}

function positiveInt(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw invalidConfig(`${name} must be a positive integer`);
  }
  return value;
}

function invalidConfig(message: string): LedgerClientError {
  return new LedgerClientError("invalid_config", message, null, null);
}
