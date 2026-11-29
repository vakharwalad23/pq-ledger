package crypto

// Receipt mirrors crypto-ts contract.ts; JSON field names are the public contract.
type Receipt struct {
	EntityID string `json:"entity_id"`
	// 0-based leaf index in the entity's Merkle tree
	Seq uint64 `json:"seq"`
	// standard base64 of LeafHash(canonical entry bytes)
	LeafHash string `json:"leaf_hash"`
	// unix milliseconds
	ReceivedAt int64 `json:"received_at"`
	// latest signed checkpoint size when the entry was accepted; later proofs extend from it
	PrevSize uint64 `json:"prev_size"`
}

// InclusionProofJSON mirrors crypto-ts contract.ts InclusionProof; the name InclusionProof is the proof function.
type InclusionProofJSON struct {
	EntityID string `json:"entity_id"`
	Seq      uint64 `json:"seq"`
	Size     uint64 `json:"size"`
	LeafHash string `json:"leaf_hash"`
	// RFC 9162 audit path, standard base64, leaf side first
	Proof []string `json:"proof"`
}

// ConsistencyProofJSON mirrors crypto-ts contract.ts ConsistencyProof; the name ConsistencyProof is the proof function.
type ConsistencyProofJSON struct {
	EntityID string `json:"entity_id"`
	OldSize  uint64 `json:"old_size"`
	NewSize  uint64 `json:"new_size"`
	// RFC 9162 consistency path, standard base64
	Proof []string `json:"proof"`
}

// InitResult mirrors crypto-ts contract.ts.
type InitResult struct {
	// entity-<entity_id>
	Repo string `json:"repo"`
	// latest signed checkpoint size
	Size    uint64 `json:"size"`
	HeadSHA string `json:"head_sha"`
}
