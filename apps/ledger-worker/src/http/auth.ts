import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { LedgerError } from "../core/errors.ts";

export const SIG_HEADER = "X-Ledger-Sig";
export const TS_HEADER = "X-Ledger-Ts";
const MAX_SKEW_S = 300;
const MS_PER_S = 1000;
const TS_PATTERN = /^[0-9]{1,12}$/;
const SIG_PATTERN = /^[0-9a-f]{64}$/;
const BEARER_PREFIX = "Bearer ";

export type AuthFailure =
  | "missing_signature"
  | "bad_timestamp"
  | "clock_skew"
  | "bad_signature"
  | "bad_admin_token";

export interface SignedRequest {
  readonly method: string;
  // path plus query string exactly as sent, e.g. /v1/entities/e1/checkpoint?size=4
  readonly target: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

// method and target are signed too, so a captured GET cannot be replayed against another path
export function checkHmac(
  secret: string,
  request: SignedRequest,
  nowMs: number,
): AuthFailure | null {
  requireSecret("API_HMAC_SECRET", secret);
  const ts = request.headers.get(TS_HEADER);
  const sig = request.headers.get(SIG_HEADER);
  if (ts === null || sig === null) return "missing_signature";
  if (!TS_PATTERN.test(ts)) return "bad_timestamp";
  if (Math.abs(nowMs / MS_PER_S - Number(ts)) > MAX_SKEW_S) {
    return "clock_skew";
  }
  if (!SIG_PATTERN.test(sig)) return "bad_signature";
  const expected = createHmac("sha256", secret)
    .update(`${ts}\n${request.method}\n${request.target}\n`)
    .update(request.body)
    .digest();
  return timingSafeEqual(expected, Buffer.from(sig, "hex"))
    ? null
    : "bad_signature";
}

// digests first: timingSafeEqual needs equal lengths, and a token's length is secret too
export function checkAdminToken(
  expected: string,
  authorization: string | null,
): AuthFailure | null {
  requireSecret("ADMIN_TOKEN", expected);
  if (authorization?.startsWith(BEARER_PREFIX) !== true) {
    return "bad_admin_token";
  }
  const given = authorization.slice(BEARER_PREFIX.length);
  return timingSafeEqual(digest(expected), digest(given))
    ? null
    : "bad_admin_token";
}

// an empty secret would let anyone sign or match; fail closed instead
function requireSecret(name: string, value: string): void {
  if (value === "") {
    throw new LedgerError("invalid_config", `${name} is empty`);
  }
}

function digest(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}
