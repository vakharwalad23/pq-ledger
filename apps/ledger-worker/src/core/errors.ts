type LedgerErrorCode =
  | "invalid_git_object"
  | "invalid_git_report"
  | "missing_git_tree"
  | "git_push_http"
  | "git_push_rejected"
  | "invalid_config"
  | "key_mismatch"
  | "invalid_request"
  | "invalid_event"
  | "invalid_entity_id"
  | "invalid_email"
  | "entity_mismatch"
  | "event_id_conflict"
  | "email_send_failed"
  | "witness_rejected"
  | "not_found"
  | "corrupt_state";

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

// log fields for any thrown value: LedgerError, CryptoError and ArtifactsError all carry a string code
export function describeError(error: unknown): {
  readonly error_code: string;
  readonly error: string;
} {
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "unknown";
  return {
    error_code: code,
    error: error instanceof Error ? error.message : String(error),
  };
}
