package crypto

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	tdnote "github.com/transparency-dev/formats/note"
	"golang.org/x/mod/sumdb/note"
)

type cosignatureVectors struct {
	Checkpoint string `json:"checkpoint"`
	Cosigners  []struct {
		Algorithm string `json:"algorithm"`
		Vkey      string `json:"vkey"`
		Line      string `json:"line"`
	} `json:"cosigners"`
}

const cosignatureVectorExtension = "vector-extension 1\n"

func TestCosignatureVectorsVerifyHereAndInReference(t *testing.T) {
	if os.Getenv("UPDATE_VECTORS") != "" {
		writeCosignatureVectors(t)
	}
	var v cosignatureVectors
	loadVector(t, "cosignature", &v)
	if len(v.Cosigners) != len(cosigAlgorithms()) {
		t.Fatalf("want one cosigner per algorithm, got %d", len(v.Cosigners))
	}
	var all []NoteVerifier
	lines := ""
	for _, c := range v.Cosigners {
		verifier, err := CosignerFromVkey(c.Vkey)
		if err != nil {
			t.Fatalf("%s: %v", c.Algorithm, err)
		}
		if verifier.Algorithm != c.Algorithm {
			t.Errorf("algorithm = %s, want %s", verifier.Algorithm, c.Algorithm)
		}
		cosigned := v.Checkpoint + "\n" + c.Line
		if _, err := VerifyNote(cosigned, []NoteVerifier{verifier}); err != nil {
			t.Errorf("%s: %v", c.Algorithm, err)
		}
		reference, err := tdnote.NewVerifierForCosignatureV1(c.Vkey)
		if err != nil {
			t.Fatalf("reference %s: %v", c.Algorithm, err)
		}
		if _, err := note.Open([]byte(cosigned), note.VerifierList(reference)); err != nil {
			t.Errorf("reference rejects %s: %v", c.Algorithm, err)
		}
		all = append(all, verifier)
		lines += c.Line
	}
	verified, err := VerifyNote(v.Checkpoint+"\n"+lines, all)
	if err != nil || len(verified.Verified) != len(all) {
		t.Errorf("both cosignatures: %d verified, %v", len(verified.Verified), err)
	}
}

// Ed25519 commits to extension lines, ML-DSA-44 only to origin, size and root
func TestCosignatureCoverage(t *testing.T) {
	var v cosignatureVectors
	loadVector(t, "cosignature", &v)
	withoutExtension := strings.TrimSuffix(v.Checkpoint, cosignatureVectorExtension)
	c, err := ParseCheckpoint(v.Checkpoint)
	if err != nil {
		t.Fatal(err)
	}
	c.Root[0] ^= 1
	tamperedRoot, err := EncodeCheckpoint(c)
	if err != nil {
		t.Fatal(err)
	}
	for _, cosigner := range v.Cosigners {
		verifier, err := CosignerFromVkey(cosigner.Vkey)
		if err != nil {
			t.Fatal(err)
		}
		_, err = VerifyNote(withoutExtension+"\n"+cosigner.Line, []NoteVerifier{verifier})
		coversExtensions := cosigner.Algorithm == "Ed25519-cosignature"
		if coversExtensions != errors.Is(err, ErrInvalidSignature) {
			t.Errorf("%s without extension: %v", cosigner.Algorithm, err)
		}
		_, err = VerifyNote(tamperedRoot+"\n"+cosigner.Line, []NoteVerifier{verifier})
		if !errors.Is(err, ErrInvalidSignature) {
			t.Errorf("%s with tampered root: %v", cosigner.Algorithm, err)
		}
	}
}

func TestCosignerAndLogKeysDoNotMix(t *testing.T) {
	var cosig cosignatureVectors
	loadVector(t, "cosignature", &cosig)
	for _, c := range cosig.Cosigners {
		if _, err := VerifierFromVkey(c.Vkey); !errors.Is(err, ErrInvalidKey) {
			t.Errorf("VerifierFromVkey(%s) = %v, want invalid_key", c.Algorithm, err)
		}
	}
	logKey := loadSignedNote(t).Ed25519.Vkey
	if _, err := CosignerFromVkey(logKey); !errors.Is(err, ErrInvalidKey) {
		t.Errorf("CosignerFromVkey(log Ed25519 key) = %v, want invalid_key", err)
	}
}

// the reference implementation signs the vectors, so ours is checked against an independent signer
func writeCosignatureVectors(t *testing.T) {
	t.Helper()
	root := sha256.Sum256([]byte("cosignature vector"))
	checkpoint := "example.com/ledger/v1/cosig-vector\n42\n" +
		base64.StdEncoding.EncodeToString(root[:]) + "\n" + cosignatureVectorExtension
	ed25519Skey, ed25519Vkey, err := note.GenerateKey(rand.Reader, "witness.example/ed25519")
	if err != nil {
		t.Fatal(err)
	}
	ed25519CosigVkey, err := tdnote.VKeyToCosignatureV1(ed25519Vkey)
	if err != nil {
		t.Fatal(err)
	}
	mldsaSkey, mldsaVkey, err := tdnote.GenerateMLDSAKey("witness.example/mldsa44")
	if err != nil {
		t.Fatal(err)
	}
	v := cosignatureVectors{Checkpoint: checkpoint}
	for _, k := range []struct{ alg, skey, vkey string }{
		{"Ed25519-cosignature", ed25519Skey, ed25519CosigVkey},
		{"ML-DSA-44-cosignature", mldsaSkey, mldsaVkey},
	} {
		signer, err := tdnote.NewSignerForCosignatureV1(k.skey)
		if err != nil {
			t.Fatal(err)
		}
		signed, err := note.Sign(&note.Note{Text: checkpoint}, signer)
		if err != nil {
			t.Fatal(err)
		}
		line := strings.TrimPrefix(string(signed), checkpoint+"\n")
		v.Cosigners = append(v.Cosigners, struct {
			Algorithm string `json:"algorithm"`
			Vkey      string `json:"vkey"`
			Line      string `json:"line"`
		}{k.alg, k.vkey, line})
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	// vectors stay ASCII: the em dash is written as a JSON escape
	text := strings.ReplaceAll(string(data), "\xe2\x80\x94", "\x5cu2014") + "\n"
	path := filepath.Join("..", "..", "testdata", "vectors", "cosignature.json")
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}
