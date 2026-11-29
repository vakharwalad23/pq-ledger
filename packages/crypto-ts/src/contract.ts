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

export interface InclusionProof {
  readonly entity_id: string;
  readonly seq: number;
  readonly size: number;
  readonly leaf_hash: string;
  // RFC 9162 audit path, standard base64, leaf side first
  readonly proof: readonly string[];
}

export interface ConsistencyProof {
  readonly entity_id: string;
  readonly old_size: number;
  readonly new_size: number;
  // RFC 9162 consistency path, standard base64
  readonly proof: readonly string[];
}

export interface InitResult {
  // entity-<entity_id>
  readonly repo: string;
  // latest signed checkpoint size
  readonly size: number;
  readonly head_sha: string;
}
