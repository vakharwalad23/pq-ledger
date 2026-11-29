package crypto

import (
	"errors"
	"testing"
)

func TestDataHashMatchesSharedVectors(t *testing.T) {
	var v struct {
		DataHash []struct {
			Name, Input, Hash string
		} `json:"data_hash"`
	}
	loadVector(t, "sdk", &v)
	if len(v.DataHash) == 0 {
		t.Fatal("no data_hash vectors")
	}
	for _, c := range v.DataHash {
		got, err := DataHash([]byte(c.Input))
		if err != nil || got != c.Hash {
			t.Errorf("%s: got %q, %v; want %q", c.Name, got, err, c.Hash)
		}
	}
}

func TestDataHashRejectsInvalidJSON(t *testing.T) {
	if _, err := DataHash([]byte("{")); !errors.Is(err, ErrInvalidJSON) {
		t.Errorf("err = %v, want ErrInvalidJSON", err)
	}
}
