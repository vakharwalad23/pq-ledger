type LedgerErrorCode =
  | "invalid_git_object"
  | "invalid_git_report"
  | "missing_git_tree"
  | "git_push_http"
  | "git_push_rejected"
  | "invalid_config"
  | "key_mismatch"
  | "invalid_event"
  | "invalid_entity_id"
  | "invalid_email"
  | "entity_mismatch"
  | "event_id_conflict"
  | "not_found"
  | "corrupt_state";

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
