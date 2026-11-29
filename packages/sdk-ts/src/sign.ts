import { toHex } from "@pq-ledger/crypto-ts";

export const SIG_HEADER = "X-Ledger-Sig";
export const TS_HEADER = "X-Ledger-Ts";

const encoder = new TextEncoder();

// Web Crypto, not node:crypto, so the client also runs inside Workers
export async function signRequest(
  secret: string,
  ts: string,
  method: string,
  target: string,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${ts}\n${method}\n${target}\n${body}`),
  );
  return toHex(new Uint8Array(mac));
}
