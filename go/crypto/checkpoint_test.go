package crypto

import (
	"encoding/base64"
	"errors"
	"slices"
	"strings"
	"testing"
)

type checkpointVectors struct {
	Valid []struct {
		Name, Origin, Root, Text string
		Size                     uint64
		Extensions               []string
	}
	Invalid []struct {
		Name, Text string
	}
}

func isCheckpointError(err error) bool {
	return errors.Is(err, ErrInvalidCheckpoint) || errors.Is(err, ErrInvalidEncoding) || errors.Is(err, ErrInvalidHash)
}

func baseCheckpoint() Checkpoint {
	return Checkpoint{Origin: "example.com/ledger/v1/entity-1", Size: 1, Root: emptyRoot()}
}

func TestCheckpointsParseAndEncodeByteExactAgainstSharedVectors(t *testing.T) {
	var v checkpointVectors
	loadVector(t, "checkpoint", &v)
	for _, c := range v.Valid {
		parsed, err := ParseCheckpoint(c.Text)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		root := base64.StdEncoding.EncodeToString(parsed.Root[:])
		if parsed.Origin != c.Origin || parsed.Size != c.Size || root != c.Root || !slices.Equal(parsed.Extensions, c.Extensions) {
			t.Errorf("%s: parsed %+v", c.Name, parsed)
		}
		if text, err := EncodeCheckpoint(parsed); err != nil || text != c.Text {
			t.Errorf("%s: encoded %q, %v", c.Name, text, err)
		}
	}
}

func TestCheckpointParserRejectsSharedInvalidVectors(t *testing.T) {
	var v checkpointVectors
	loadVector(t, "checkpoint", &v)
	for _, c := range v.Invalid {
		if _, err := ParseCheckpoint(c.Text); !isCheckpointError(err) {
			t.Errorf("%s: err = %v", c.Name, err)
		}
	}
}

func TestCheckpointParserRejectsSizesBeyond2To53(t *testing.T) {
	text, err := EncodeCheckpoint(baseCheckpoint())
	if err != nil {
		t.Fatal(err)
	}
	for _, size := range []string{"9007199254740992", "18446744073709551616"} {
		if _, err := ParseCheckpoint(strings.Replace(text, "\n1\n", "\n"+size+"\n", 1)); !isCheckpointError(err) {
			t.Errorf("size %s: err = %v", size, err)
		}
	}
}

func TestCheckpointEncoderRejectsFieldsThatWouldNotRoundTrip(t *testing.T) {
	edits := []func(*Checkpoint){
		func(c *Checkpoint) { c.Origin = "" },
		func(c *Checkpoint) { c.Origin = "a\nb" },
		func(c *Checkpoint) { c.Origin = "\xff" },
		func(c *Checkpoint) { c.Size = maxCheckpointSize + 1 },
		func(c *Checkpoint) { c.Extensions = []string{""} },
		func(c *Checkpoint) { c.Extensions = []string{"two\nlines"} },
	}
	for i, edit := range edits {
		c := baseCheckpoint()
		edit(&c)
		if _, err := EncodeCheckpoint(c); !isCheckpointError(err) {
			t.Errorf("case %d: err = %v", i, err)
		}
	}
}
