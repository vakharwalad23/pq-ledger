export type HttpErrorCode =
  | "not_found"
  | "method_not_allowed"
  | "unauthorized"
  | "payload_too_large"
  | "rate_limited";

const BAD_REQUEST = 400;
const INTERNAL_ERROR = 500;
const BAD_GATEWAY = 502;
const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  invalid_request: BAD_REQUEST,
  invalid_event: BAD_REQUEST,
  invalid_entity_id: BAD_REQUEST,
  invalid_email: BAD_REQUEST,
  invalid_range: BAD_REQUEST,
  INVALID_TTL: BAD_REQUEST,
  unauthorized: 401,
  not_found: 404,
  NOT_FOUND: 404,
  method_not_allowed: 405,
  entity_mismatch: 409,
  event_id_conflict: 409,
  payload_too_large: 413,
  rate_limited: 429,
  email_send_failed: BAD_GATEWAY,
  git_push_http: BAD_GATEWAY,
  git_push_rejected: BAD_GATEWAY,
  UPSTREAM_UNAVAILABLE: BAD_GATEWAY,
};

// codes from LedgerError, CryptoError and ArtifactsError; anything unmapped is ours to fix
export function statusFor(code: string): number {
  return STATUS_BY_CODE[code] ?? INTERNAL_ERROR;
}

// 5xx detail stays in the logs; callers get the code and request id to quote
export function errorResponse(
  code: string,
  message: string,
  requestId: string,
): Response {
  const status = statusFor(code);
  const body =
    status >= INTERNAL_ERROR
      ? { error: code, request_id: requestId }
      : { error: code, message, request_id: requestId };
  return Response.json(body, { status });
}
