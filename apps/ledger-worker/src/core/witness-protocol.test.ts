import assert from "node:assert/strict";
import { test } from "node:test";
import { asHash32, toBase64 } from "@pq-ledger/crypto-ts";
import {
  addCheckpointBody,
  parseAddCheckpointReply,
} from "./witness-protocol.ts";

const NOTE = "example.com/log\n2\nAAAA\n\nSIGNATURES\n";
const proof = [asHash32(new Uint8Array(32).fill(1))];

test("add-checkpoint body is old size, proof lines, blank line, note", () => {
  assert.equal(
    addCheckpointBody(1, proof, NOTE),
    `old 1\n${toBase64(proof[0] ?? new Uint8Array())}\n\n${NOTE}`,
  );
  assert.equal(addCheckpointBody(0, [], NOTE), `old 0\n\n${NOTE}`);
});

test("only a well-formed 409 is a conflict; other failures are rejections", () => {
  assert.deepEqual(parseAddCheckpointReply(200, "text/plain", "LINE\n"), {
    kind: "cosigned",
    body: "LINE\n",
  });
  assert.deepEqual(
    parseAddCheckpointReply(409, "text/x.tlog.size; charset=utf-8", "17\n"),
    { kind: "conflict", size: 17 },
  );
  for (const [contentType, body] of [
    ["text/plain", "17\n"],
    [null, "17\n"],
    ["text/x.tlog.size", "017\n"],
    ["text/x.tlog.size", "17"],
    ["text/x.tlog.size", "99999999999999999999\n"],
  ] as const) {
    assert.deepEqual(parseAddCheckpointReply(409, contentType, body), {
      kind: "rejected",
      status: 409,
    });
  }
  for (const status of [400, 403, 404, 422, 503]) {
    assert.deepEqual(parseAddCheckpointReply(status, null, ""), {
      kind: "rejected",
      status,
    });
  }
});
