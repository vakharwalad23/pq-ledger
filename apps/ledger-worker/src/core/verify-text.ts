// served at VERIFY_URL; witness emails link here
export function verifyInstructions(keysUrl: string): string {
  return `How to verify a PQ Ledger

Each entity's ledger is a git repo of entries and signed checkpoints.
Checkpoints are signed with ML-DSA-65 and Ed25519; a witness holds copies by email.

1. Get the repo remote and a read token from the ledger operator.
2. Clone:
   ledger-verify clone <remote> --token <read-token>
3. Check the whole history:
   ledger-verify check <repo-dir>
   Replays every entry, recomputes the Merkle root at every checkpoint,
   verifies every signature and the consistency between checkpoints.
4. Compare with a checkpoint you hold (for example from a witness email,
   saved to a file unchanged):
   ledger-verify compare <repo-dir> --checkpoint <file>
   Confirms the repo still holds exactly that size and root;
   otherwise reports the first diverging entry.

Exit codes: 0 intact, 1 tampered, 2 error.
Public keys: ${keysUrl}
`;
}
