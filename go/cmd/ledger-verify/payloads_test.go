package main

import (
	"strings"
	"testing"
)

func TestPayloads(t *testing.T) {
	v := loadVector(t)
	leaves := vectorLeaves(t, v.Files)
	checked, findings, err := checkPayloads(leaves, v.Payloads)
	if err != nil || checked != 2 || len(findings) != 0 {
		t.Fatalf("checked %d findings %+v err %v", checked, findings, err)
	}
	tests := []struct {
		name   string
		export string
		code   string
		seq    uint64
	}{
		{"edited payload", strings.Replace(v.Payloads, `"amount":12.5`, `"amount":13`, 1), codePayloadMismatch, 4},
		{"seq not in repo", strings.Replace(v.Payloads, `"seq":4`, `"seq":9`, 1), codePayloadMissing, 9},
	}
	for _, tt := range tests {
		_, findings, err := checkPayloads(leaves, tt.export)
		if err != nil || len(findings) != 1 || findings[0].Code != tt.code || *findings[0].Seq != tt.seq {
			t.Fatalf("%s: findings %+v err %v", tt.name, findings, err)
		}
	}
	for _, bad := range []string{"{}\n", `{"seq":3,"event":[1]}` + "\n", "not json\n"} {
		if _, _, err := checkPayloads(leaves, bad); errorCode(err) != codeInvalidExport {
			t.Fatalf("%q: err %v", bad, err)
		}
	}
}
