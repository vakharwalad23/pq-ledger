import { type Hash32, toBase64 } from "@pq-ledger/crypto-ts";

export interface WitnessCheckpoint {
  readonly entityId: string;
  readonly size: number;
  readonly root: Hash32;
  // signed note, sent unchanged so the witness copy verifies byte for byte
  readonly note: string;
}

export interface WitnessMessage {
  readonly subject: string;
  readonly text: string;
}

export function witnessMessage(
  checkpoint: WitnessCheckpoint,
  verifyUrl: string,
): WitnessMessage {
  const { entityId, size, root, note } = checkpoint;
  const entries = String(size);
  return {
    subject: `Your ledger checkpoint: ${entries} entries`,
    text: `You are a witness for ledger ${entityId}. Keep this email: it is an independent copy of the ledger's signed state.

Entity: ${entityId}
Entries: ${entries}
Root hash: ${toBase64(root)}

Signed checkpoint (from the first line to the last signature line):

${note}
To verify:
1. Save the signed checkpoint above to a file, unchanged.
2. Get the repo remote and a read token from the ledger operator, then run:
   ledger-verify clone <remote> --token <read-token>
3. Run: ledger-verify compare <repo-dir> --checkpoint <saved file>
   It checks the signatures and that the ledger still holds exactly this history.

Instructions: ${verifyUrl}
`,
  };
}
