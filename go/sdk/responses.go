package sdk

import (
	"encoding/json"
	"fmt"
)

// required response fields, same as the TS SDK guards (packages/sdk-ts/src/responses.ts); extra fields stay allowed
func initResultFields() []string { return []string{"repo", "size", "head_sha"} }

func receiptFields() []string {
	return []string{"entity_id", "seq", "leaf_hash", "received_at", "prev_size"}
}

func inclusionProofFields() []string {
	return []string{"entity_id", "seq", "size", "leaf_hash", "proof"}
}

// Go only: the TS SDK has no resend
func resendFields() []string { return []string{"size"} }

// encoding/json leaves a missing or null field at its zero value; a zero seq stored as a receipt would be silently wrong
func missingField(raw json.RawMessage, fields []string) string {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return "object"
	}
	for _, f := range fields {
		if v, ok := obj[f]; !ok || string(v) == "null" {
			return f
		}
	}
	return ""
}

func requireFields(fields []string) func([]byte) string {
	return func(body []byte) string { return missingField(body, fields) }
}

func requireReceipts(body []byte) string {
	var list struct {
		Receipts []json.RawMessage `json:"receipts"`
	}
	if err := json.Unmarshal(body, &list); err != nil || list.Receipts == nil {
		return "receipts"
	}
	for i, r := range list.Receipts {
		if f := missingField(r, receiptFields()); f != "" {
			return fmt.Sprintf("receipts[%d].%s", i, f)
		}
	}
	return ""
}
