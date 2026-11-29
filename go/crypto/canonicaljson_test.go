package crypto

import (
	"errors"
	"testing"
)

type canonicalJSONVectors struct {
	Valid []struct {
		Name, Input, Canonical string
	}
	Invalid []struct {
		Name, Input string
	}
}

func TestCanonicalJSONMatchesSharedVectors(t *testing.T) {
	var v canonicalJSONVectors
	loadVector(t, "canonical-json", &v)
	for _, c := range v.Valid {
		got, err := CanonicalJSON([]byte(c.Input))
		if err != nil || string(got) != c.Canonical {
			t.Errorf("%s: got %q, %v; want %q", c.Name, got, err, c.Canonical)
		}
	}
}

func TestCanonicalJSONRejectsSharedInvalidVectors(t *testing.T) {
	var v canonicalJSONVectors
	loadVector(t, "canonical-json", &v)
	for _, c := range v.Invalid {
		if _, err := CanonicalJSON([]byte(c.Input)); !errors.Is(err, ErrInvalidJSON) {
			t.Errorf("%s: err = %v, want ErrInvalidJSON", c.Name, err)
		}
	}
}

func TestCanonicalJSONRejectsInputOutsideTheJSONDataModel(t *testing.T) {
	inputs := []string{
		"",
		"{",
		`{"a":1} {"b":2}`,
		"[1e400]",
		"[-1e400]",
		"\"\xff\"",
		`["\ud800x"]`,
		`["\ud800A"]`,
		`["\ud800\ud800"]`,
	}
	for _, in := range inputs {
		if _, err := CanonicalJSON([]byte(in)); !errors.Is(err, ErrInvalidJSON) {
			t.Errorf("%q: err = %v, want ErrInvalidJSON", in, err)
		}
	}
}

func TestCanonicalJSONMatchesJSONStringifyOnEdgeCases(t *testing.T) {
	cases := map[string]string{
		`["\\ud800"]`:      `["\\ud800"]`,
		`{"<&>":"\u2028"}`: "{\"<&>\":\"\u2028\"}",
		`1e-400`:           `0`,
		`"\u00e9"`:         "\"\u00e9\"",
	}
	for in, want := range cases {
		got, err := CanonicalJSON([]byte(in))
		if err != nil || string(got) != want {
			t.Errorf("%q: got %q, %v; want %q", in, got, err, want)
		}
	}
}
