type LedgerErrorCode =
  | "invalid_git_object"
  | "invalid_git_report"
  | "missing_git_tree"
  | "git_push_http";

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
