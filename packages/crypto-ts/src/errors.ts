type CryptoErrorCode =
  | "invalid_json"
  | "invalid_encoding"
  | "invalid_hash"
  | "invalid_range"
  | "invalid_checkpoint"
  | "invalid_note"
  | "invalid_signature"
  | "invalid_key";

export class CryptoError extends Error {
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
