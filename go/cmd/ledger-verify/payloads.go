package main

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

// SDK hash_only replaces data with {"sha256": DataHash(data)}
const hashOnlyField = "sha256"

// one export line: the receipt seq and the event as the app built it, data in clear
type exportLine struct {
	Seq   *uint64         `json:"seq"`
	Event json.RawMessage `json:"event"`
}

// checkPayloads rebuilds each exported event's hash_only envelope and matches its leaf at seq
func checkPayloads(leaves []crypto.Hash, export string) (int, []finding, error) {
	var findings []finding
	checked := 0
	for i, line := range strings.Split(strings.TrimSuffix(export, "\n"), "\n") {
		var e exportLine
		if err := json.Unmarshal([]byte(line), &e); err != nil || e.Seq == nil || e.Event == nil {
			return 0, nil, fail(codeInvalidExport, "export line %d: want {\"seq\": n, \"event\": {...}}", i+1)
		}
		leaf, err := hashOnlyLeaf(e.Event)
		if err != nil {
			return 0, nil, fail(codeInvalidExport, "export line %d: %w", i+1, err)
		}
		checked++
		seq := *e.Seq
		switch {
		case seq >= uint64(len(leaves)):
			findings = append(findings, seqFinding(codePayloadMissing, seq, "", fmt.Sprintf("repo proves only %d entries", len(leaves))))
		case leaves[seq] != leaf:
			findings = append(findings, seqFinding(codePayloadMismatch, seq, "", "exported event does not hash to the ledger leaf"))
		}
	}
	return checked, findings, nil
}

func hashOnlyLeaf(event json.RawMessage) (crypto.Hash, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(event, &fields); err != nil || fields == nil {
		return crypto.Hash{}, fmt.Errorf("event is not a JSON object")
	}
	if data, ok := fields["data"]; ok {
		hash, err := crypto.DataHash(data)
		if err != nil {
			return crypto.Hash{}, fmt.Errorf("data: %w", err)
		}
		wrapped, err := json.Marshal(map[string]string{hashOnlyField: hash})
		if err != nil {
			return crypto.Hash{}, err
		}
		fields["data"] = wrapped
	}
	envelope, err := json.Marshal(fields)
	if err != nil {
		return crypto.Hash{}, err
	}
	canonical, err := crypto.CanonicalJSON(envelope)
	if err != nil {
		return crypto.Hash{}, err
	}
	return crypto.LeafHash(canonical), nil
}
