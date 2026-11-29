import { type Hash32, toBase64 } from "@pq-ledger/crypto-ts";

const SIZE_CONTENT_TYPE = "text/x.tlog.size";
const SIZE_BODY = /^(?:0|[1-9][0-9]*)\n$/;
const HTTP_OK = 200;
const HTTP_CONFLICT = 409;

export type AddCheckpointReply =
  | { readonly kind: "cosigned"; readonly body: string }
  // the witness holds another size for this origin; retry from it
  | { readonly kind: "conflict"; readonly size: number }
  | { readonly kind: "rejected"; readonly status: number };

// C2SP tlog-witness add-checkpoint: "old <size>", consistency proof lines, blank line, signed checkpoint
export function addCheckpointBody(
  oldSize: number,
  proof: readonly Hash32[],
  note: string,
): string {
  return [`old ${String(oldSize)}`, ...proof.map(toBase64), "", note].join(
    "\n",
  );
}

export function parseAddCheckpointReply(
  status: number,
  contentType: string | null,
  body: string,
): AddCheckpointReply {
  if (status === HTTP_OK) return { kind: "cosigned", body };
  const mediaType = contentType?.split(";")[0]?.trim();
  if (
    status === HTTP_CONFLICT &&
    mediaType === SIZE_CONTENT_TYPE &&
    SIZE_BODY.test(body)
  ) {
    const size = Number(body.trimEnd());
    if (Number.isSafeInteger(size)) return { kind: "conflict", size };
  }
  return { kind: "rejected", status };
}
