package main

import (
	"encoding/json"
	"testing"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

func proofJSON(t *testing.T, p crypto.InclusionProofJSON) []byte {
	t.Helper()
	data, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func vectorProof(t *testing.T, v repoVector, seq, size uint64) crypto.InclusionProofJSON {
	t.Helper()
	leaves := vectorLeaves(t, v.Files)
	path, err := crypto.InclusionProof(leaves, seq, size)
	if err != nil {
		t.Fatal(err)
	}
	p := crypto.InclusionProofJSON{EntityID: "acct_42", Seq: seq, Size: size, LeafHash: encodeHash(leaves[seq]), Proof: []string{}}
	for _, h := range path {
		p.Proof = append(p.Proof, encodeHash(h))
	}
	return p
}

func TestInclusion(t *testing.T) {
	v := loadVector(t)
	keys := vectorKeys(t, v)
	good := vectorProof(t, v, 3, 5)
	in := func(p crypto.InclusionProofJSON, note, receiptLeaf string) inclusionInput {
		return inclusionInput{seq: 3, proof: proofJSON(t, p), note: note, keys: keys, receiptLeaf: receiptLeaf}
	}
	r, err := checkInclusion(in(good, v.Files[checkpoint5], good.LeafHash))
	if err != nil || len(r.Findings) != 0 || r.Size != 5 || *r.Seq != 3 {
		t.Fatalf("report %+v err %v", r, err)
	}

	badPath := good
	badPath.Proof = append([]string{good.LeafHash}, good.Proof[1:]...)
	for name, tt := range map[string]struct {
		in   inclusionInput
		code string
	}{
		"other receipt leaf": {in(good, v.Files[checkpoint5], good.Proof[0]), codeLeafMismatch},
		"wrong audit path":   {in(badPath, v.Files[checkpoint5], ""), codeProofMismatch},
	} {
		r, err := checkInclusion(tt.in)
		if err != nil || len(r.Findings) != 1 || r.Findings[0].Code != tt.code {
			t.Fatalf("%s: findings %+v err %v", name, r.Findings, err)
		}
	}

	otherSeq, otherEntity := good, good
	otherSeq.Seq = 4
	otherEntity.EntityID = "acct_43"
	for name, tt := range map[string]struct {
		in   inclusionInput
		code string
	}{
		"seq differs from --seq":  {in(otherSeq, v.Files[checkpoint5], ""), codeInvalidArgs},
		"checkpoint of size 3":    {in(good, v.Files[checkpoint3], ""), codeInvalidArgs},
		"other entity":            {in(otherEntity, v.Files[checkpoint5], ""), codeInvalidArgs},
		"unsigned checkpoint":     {in(good, "example.com/ledger/v1/acct_42\n5\nroot\n\n", ""), codeInvalidCheckpoint},
		"missing proof field":     {inclusionInput{seq: 3, proof: []byte(`{"entity_id":"acct_42","seq":3,"size":5,"leaf_hash":"x"}`), note: v.Files[checkpoint5], keys: keys}, codeInvalidProof},
		"proof hash not a sha256": {in(crypto.InclusionProofJSON{EntityID: "acct_42", Seq: 3, Size: 5, LeafHash: good.LeafHash, Proof: []string{"AA=="}}, v.Files[checkpoint5], ""), codeInvalidProof},
	} {
		if _, err := checkInclusion(tt.in); errorCode(err) != tt.code {
			t.Fatalf("%s: err %v, want %s", name, err, tt.code)
		}
	}
}
