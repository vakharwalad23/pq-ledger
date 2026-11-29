package sdk

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestSignMatchesSharedVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "vectors", "sdk.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		RequestSig []struct {
			Name, Secret, TS, Method, Target, Body, Sig string
		} `json:"request_sig"`
	}
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.RequestSig) == 0 {
		t.Fatal("no request_sig vectors")
	}
	for _, c := range v.RequestSig {
		if got := sign([]byte(c.Secret), c.TS, c.Method, c.Target, []byte(c.Body)); got != c.Sig {
			t.Errorf("%s: got %s, want %s", c.Name, got, c.Sig)
		}
	}
}
