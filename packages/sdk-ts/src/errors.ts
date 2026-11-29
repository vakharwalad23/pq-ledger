export class LedgerClientError extends Error {
  // Worker error code, or client-side invalid_config, network_error, unexpected_response
  readonly code: string;
  // null when no HTTP response arrived
  readonly status: number | null;
  // quote it when reporting; it is the request_id in the Worker logs
  readonly requestId: string | null;

  constructor(
    code: string,
    message: string,
    status: number | null,
    requestId: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
    this.status = status;
    this.requestId = requestId;
  }
}
