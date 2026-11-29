package main

import (
	"encoding/json"
	"strings"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

// pointers tell a missing or null field from a zero value
type proofFile struct {
	EntityID *string  `json:"entity_id"`
	Seq      *uint64  `json:"seq"`
	Size     *uint64  `json:"size"`
	LeafHash *string  `json:"leaf_hash"`
	Proof    []string `json:"proof"`
}

type inclusionInput struct {
	seq   uint64
	proof []byte
	note  string
	keys  []crypto.NoteVerifier
	// leaf_hash from the app's stored receipt; empty skips the check
	receiptLeaf string
}

// checkInclusion verifies a GET /proof/inclusion response against a signed checkpoint of the same size
func checkInclusion(in inclusionInput) (report, error) {
	var p proofFile
	if err := json.Unmarshal(in.proof, &p); err != nil || p.EntityID == nil || p.Seq == nil || p.Size == nil || p.LeafHash == nil || p.Proof == nil {
		return report{}, fail(codeInvalidProof, "proof file is not an InclusionProof")
	}
	if *p.Seq != in.seq {
		return report{}, fail(codeInvalidArgs, "proof is for seq %d, --seq is %d", *p.Seq, in.seq)
	}
	cp, _, err := verifyCheckpoint(in.note, in.keys)
	if err != nil {
		return report{}, fail(codeInvalidCheckpoint, "checkpoint: %w", err)
	}
	if cp.Size != *p.Size {
		return report{}, fail(codeInvalidArgs, "proof is for size %d, checkpoint is size %d", *p.Size, cp.Size)
	}
	// origin = ORIGIN_PREFIX + entity_id
	if !strings.HasSuffix(cp.Origin, "/"+*p.EntityID) {
		return report{}, fail(codeInvalidArgs, "proof is for entity %q, checkpoint origin is %q", *p.EntityID, cp.Origin)
	}
	leaf, ok := decodeHash(*p.LeafHash)
	if !ok {
		return report{}, fail(codeInvalidProof, "leaf_hash is not a base64 SHA-256 hash")
	}
	path := make([]crypto.Hash, len(p.Proof))
	for i, text := range p.Proof {
		if path[i], ok = decodeHash(text); !ok {
			return report{}, fail(codeInvalidProof, "proof[%d] is not a base64 SHA-256 hash", i)
		}
	}
	r := report{Origin: cp.Origin, Size: cp.Size, Seq: &in.seq, LeafHash: *p.LeafHash}
	if in.receiptLeaf != "" && in.receiptLeaf != *p.LeafHash {
		r.Findings = append(r.Findings, seqFinding(codeLeafMismatch, in.seq, "", "proof is for another leaf than the receipt's leaf_hash"))
	}
	if !crypto.VerifyInclusion(leaf, in.seq, cp.Size, path, cp.Root) {
		r.Findings = append(r.Findings, seqFinding(codeProofMismatch, in.seq, "", "proof does not lead to the checkpoint root"))
	}
	return r, nil
}
