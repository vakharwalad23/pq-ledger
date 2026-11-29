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
