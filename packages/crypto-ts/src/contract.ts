export interface Receipt {
  readonly entity_id: string;
  // 0-based leaf index in the entity's Merkle tree
  readonly seq: number;
  // standard base64 of leafHash(canonical entry bytes)
  readonly leaf_hash: string;
  // unix milliseconds
  readonly received_at: number;
  // latest signed checkpoint size when the entry was accepted; later proofs extend from it
  readonly prev_size: number;
}
