import assert from "node:assert/strict";
import { test } from "node:test";
import { asHash32, toBase64 } from "@pq-ledger/crypto-ts";
import { witnessMessage } from "./witness-email.ts";

test("witness email carries the checkpoint facts, the exact note and the link", () => {
  const root = asHash32(new Uint8Array(32).fill(7));
  const note = "origin\n3\nroot\n\n\u2014 key sig\n";
  const url = "https://ledger.example.com/verify";
  const { subject, text } = witnessMessage(
    { entityId: "acct_42", size: 3, root, note },
    url,
  );
  assert.equal(subject, "Your ledger checkpoint: 3 entries");
  for (const part of [
    "ledger acct_42",
    "Entries: 3",
    `Root hash: ${toBase64(root)}`,
    `\n\n${note}\n`,
    "ledger-verify compare",
    `Instructions: ${url}\n`,
  ]) {
    assert.ok(text.includes(part), part);
  }
});
