package crypto

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

type signedNoteVectors struct {
	Ed25519 struct {
		Vkey, Skey, Text, Note string
	}
	Hybrid struct {
		Vkeys      []string
		Text, Note string
	}
	Invalid []struct {
		Name, Keys, Error, Note string
	}
	JWK struct {
		Name string
		Keys []struct {
			JWK  json.RawMessage
			Vkey string
		}
	}
}

var errorKinds = map[string][]error{
	"malformed":          {ErrInvalidNote, ErrInvalidEncoding},
	"bad_signature":      {ErrInvalidSignature},
	"no_known_signature": {ErrInvalidSignature},
}

func loadSignedNote(t *testing.T) signedNoteVectors {
	t.Helper()
	var v signedNoteVectors
	loadVector(t, "signed-note", &v)
	return v
}

func mustVerifiers(t *testing.T, vkeys ...string) []NoteVerifier {
	t.Helper()
	out := make([]NoteVerifier, 0, len(vkeys))
	for _, vkey := range vkeys {
		v, err := VerifierFromVkey(vkey)
		if err != nil {
			t.Fatalf("%s: %v", vkey, err)
		}
		out = append(out, v)
	}
	return out
}

func lastField(t *testing.T, key string, skip int) []byte {
	t.Helper()
	parts := strings.SplitN(key, "+", skip+1)
	b, err := base64.StdEncoding.DecodeString(parts[skip])
	if err != nil {
		t.Fatal(err)
	}
	return b[1:]
}

// skey format: PRIVATE+KEY+<name>+<hex id>+<base64(0x01 || 32-byte seed)>
func specSigner(t *testing.T, v signedNoteVectors) NoteSigner {
	t.Helper()
	jwk, err := json.Marshal(map[string]string{
		"kty": "OKP",
		"crv": "Ed25519",
		"d":   base64.RawURLEncoding.EncodeToString(lastField(t, v.Ed25519.Skey, 4)),
		"x":   base64.RawURLEncoding.EncodeToString(lastField(t, v.Ed25519.Vkey, 2)),
	})
	if err != nil {
		t.Fatal(err)
	}
	signer, err := SignerFromJWK("PeterNeumann", jwk)
	if err != nil {
		t.Fatal(err)
	}
	return signer
}

func jwkSigners(t *testing.T, v signedNoteVectors) ([]NoteSigner, []NoteVerifier) {
	t.Helper()
	var signers []NoteSigner
	var vkeys []string
	for _, k := range v.JWK.Keys {
		s, err := SignerFromJWK(v.JWK.Name, k.JWK)
		if err != nil {
			t.Fatal(err)
		}
		signers = append(signers, s)
		vkeys = append(vkeys, k.Vkey)
	}
	return signers, mustVerifiers(t, vkeys...)
}

func TestEd25519SpecNoteVerifiesAndSigningReproducesItByteForByte(t *testing.T) {
	v := loadSignedNote(t)
	verifiers := mustVerifiers(t, v.Ed25519.Vkey)
	got, err := VerifyNote(v.Ed25519.Note, verifiers)
	if err != nil || got.Text != v.Ed25519.Text || len(got.Verified) != 1 {
		t.Fatalf("verify = %+v, %v", got, err)
	}
	note, err := SignNote(v.Ed25519.Text, []NoteSigner{specSigner(t, v)})
	if err != nil || note != v.Ed25519.Note {
		t.Errorf("sign = %q, %v; want %q", note, err, v.Ed25519.Note)
	}
}

func TestHybridVectorSignedByTSVerifiesWithEachAndBothKeys(t *testing.T) {
	v := loadSignedNote(t)
	verifiers := mustVerifiers(t, v.Hybrid.Vkeys...)
	both, err := VerifyNote(v.Hybrid.Note, verifiers)
	if err != nil || both.Text != v.Hybrid.Text {
		t.Fatalf("verify = %+v, %v", both, err)
	}
	if len(both.Verified) != 2 || both.Verified[0].Algorithm != "ML-DSA-65" || both.Verified[1].Algorithm != "Ed25519" {
		t.Errorf("verified %+v", both.Verified)
	}
	for _, verifier := range verifiers {
		one, err := VerifyNote(v.Hybrid.Note, []NoteVerifier{verifier})
		if err != nil || len(one.Verified) != 1 || one.Verified[0].Algorithm != verifier.Algorithm {
			t.Errorf("%s alone: %+v, %v", verifier.Algorithm, one, err)
		}
	}
}

func TestJWKVectorSignersMatchTheirVkeysAndSignVerifiableNotes(t *testing.T) {
	v := loadSignedNote(t)
	signers, verifiers := jwkSigners(t, v)
	for i := range signers {
		if signers[i].KeyID != verifiers[i].KeyID || signers[i].Algorithm != verifiers[i].Algorithm {
			t.Errorf("signer %d: %s %x, vkey %s %x", i, signers[i].Algorithm, signers[i].KeyID, verifiers[i].Algorithm, verifiers[i].KeyID)
		}
	}
	note, err := SignNote(v.Hybrid.Text, signers)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := VerifyNote(note, verifiers); err != nil || len(got.Verified) != 2 {
		t.Errorf("verify = %+v, %v", got, err)
	}
	altered := strings.Replace(note, "entity-1", "entity-2", 1)
	if _, err := VerifyNote(altered, verifiers); !errors.Is(err, ErrInvalidSignature) {
		t.Errorf("altered text: err = %v, want ErrInvalidSignature", err)
	}
}

func TestSharedInvalidNotesAreRejected(t *testing.T) {
	v := loadSignedNote(t)
	sets := map[string][]NoteVerifier{
		"ed25519": mustVerifiers(t, v.Ed25519.Vkey),
		"hybrid":  mustVerifiers(t, v.Hybrid.Vkeys...),
	}
	for _, c := range v.Invalid {
		_, err := VerifyNote(c.Note, sets[c.Keys])
		matched := false
		for _, kind := range errorKinds[c.Error] {
			matched = matched || errors.Is(err, kind)
		}
		if !matched {
			t.Errorf("%s: err = %v, want %s", c.Name, err, c.Error)
		}
	}
}

func TestVerifierKeysWithWrongIDTypeNameOrLengthAreRejected(t *testing.T) {
	v := loadSignedNote(t)
	parts := strings.SplitN(v.Ed25519.Vkey, "+", 3)
	name, id, key := parts[0], parts[1], parts[2]
	bad := []string{
		name + "+00000000+" + key,
		name + "+" + id + "+Ah" + strings.TrimPrefix(key, "AR"),
		"bad name+" + id + "+" + key,
		name + "+" + id,
		name + "+" + id + "+AQ==",
	}
	for _, vkey := range bad {
		if _, err := VerifierFromVkey(vkey); !errors.Is(err, ErrInvalidKey) && !errors.Is(err, ErrInvalidEncoding) {
			t.Errorf("%q: err = %v", vkey, err)
		}
	}
}

func TestSignerRejectsNonJWKInputMismatchedKeysAndInvalidNames(t *testing.T) {
	v := loadSignedNote(t)
	edJWK := v.JWK.Keys[1].JWK
	mismatched := strings.Replace(string(edJWK), `"x": "`, `"x": "A`, 1)
	cases := []struct {
		name string
		jwk  string
	}{
		{"example.com.ledger.test", "null"},
		{"example.com.ledger.test", "[]"},
		{"example.com.ledger.test", `{"kty":"RSA"}`},
		{"example.com.ledger.test", `{"kty":"OKP","crv":"Ed25519"}`},
		{"example.com.ledger.test", `{"kty":"OKP","crv":"Ed25519","x":"AA","d":"AA"}`},
		{"example.com.ledger.test", mismatched},
		{"a+b", string(edJWK)},
	}
	for _, c := range cases {
		if _, err := SignerFromJWK(c.name, []byte(c.jwk)); !errors.Is(err, ErrInvalidKey) && !errors.Is(err, ErrInvalidEncoding) {
			t.Errorf("%s %s: err = %v", c.name, c.jwk, err)
		}
	}
}

func TestSignRejectsMalformedTextEmptySignerListAndUnbuiltSigners(t *testing.T) {
	v := loadSignedNote(t)
	signer := specSigner(t, v)
	for _, text := range []string{"", "no newline", "tab\there\n", "cr\r\n", "bad utf8 \xff\n"} {
		if _, err := SignNote(text, []NoteSigner{signer}); !errors.Is(err, ErrInvalidNote) {
			t.Errorf("%q: err = %v", text, err)
		}
	}
	if _, err := SignNote("ok\n", nil); !errors.Is(err, ErrInvalidNote) {
		t.Errorf("no signers: err = %v", err)
	}
	if _, err := SignNote("ok\n", []NoteSigner{{Name: "x"}}); !errors.Is(err, ErrInvalidKey) {
		t.Errorf("zero signer: err = %v", err)
	}
}

func TestVerifyRejectsUnbuiltVerifier(t *testing.T) {
	v := loadSignedNote(t)
	built := mustVerifiers(t, v.Ed25519.Vkey)[0]
	unbuilt := NoteVerifier{Name: built.Name, KeyID: built.KeyID}
	if _, err := VerifyNote(v.Ed25519.Note, []NoteVerifier{unbuilt}); !errors.Is(err, ErrInvalidKey) {
		t.Errorf("err = %v, want ErrInvalidKey", err)
	}
}

func TestKeyNamesRejectEmptySpacesAndPlusLikeCryptoTS(t *testing.T) {
	cases := map[string]bool{
		"example.com.ledger.k1": true,
		"next\xc2\x85line":      true,
		"":                      false,
		"a b":                   false,
		"a+b":                   false,
		"a\tb":                  false,
		"nb\xc2\xa0sp":          false,
		"bom\xef\xbb\xbf":       false,
		"bad\xff":               false,
	}
	for name, want := range cases {
		if got := isValidKeyName(name); got != want {
			t.Errorf("isValidKeyName(%q) = %v, want %v", name, got, want)
		}
	}
}
