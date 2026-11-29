import { parseAddCheckpointReply } from "../core/witness-protocol.ts";
import type { AddCheckpoint } from "../service/cosign.ts";

// ponytail: fixed timeout; a slow witness only delays its own cosignature to the next daily run
const ADD_CHECKPOINT_TIMEOUT_MS = 10_000;

export const httpAddCheckpoint: AddCheckpoint = async (url, body) => {
  const response = await fetch(`${url}/add-checkpoint`, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(ADD_CHECKPOINT_TIMEOUT_MS),
  });
  return parseAddCheckpointReply(
    response.status,
    response.headers.get("content-type"),
    await response.text(),
  );
};
