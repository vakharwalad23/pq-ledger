package main

import (
	"crypto/rand"
	"maps"
	"strings"
	"testing"

	tdnote "github.com/transparency-dev/formats/note"
	"github.com/vakharwalad23/pq-ledger/go/crypto"
	"golang.org/x/mod/sumdb/note"
)

const (
	cosig3 = "checkpoints/3.cosig"
	cosig5 = "checkpoints/5.cosig"
)

type testWitness struct {
	vkey     string
	signer   note.Signer
	verifier crypto.NoteVerifier
}

// witnesses sign with the transparency-dev reference implementation, as a deployed witness would
func newTestWitness(t *testing.T, name string, mldsa bool) testWitness {
	t.Helper()
	var skey, vkey string
	var err error
	if mldsa {
		skey, vkey, err = tdnote.GenerateMLDSAKey(name)
	} else {
		var plain string
		skey, plain, err = note.GenerateKey(rand.Reader, name)
		if err == nil {
			vkey, err = tdnote.VKeyToCosignatureV1(plain)
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	signer, err := tdnote.NewSignerForCosignatureV1(skey)
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := crypto.CosignerFromVkey(vkey)
	if err != nil {
		t.Fatal(err)
	}
	return testWitness{vkey: vkey, signer: signer, verifier: verifier}
}

func (w testWitness) cosign(t *testing.T, checkpointNote string) string {
	t.Helper()
	text := noteText(checkpointNote)
	signed, err := note.Sign(&note.Note{Text: text}, w.signer)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimPrefix(string(signed), text+"\n")
}

func cosignedVector(t *testing.T, ed, ml testWitness) map[string]string {
	t.Helper()
	files := maps.Clone(loadVector(t).Files)
	files[cosig3] = ed.cosign(t, files[checkpoint3])
	files[cosig5] = ed.cosign(t, files[checkpoint5]) + ml.cosign(t, files[checkpoint5])
	return files
}

func TestCosigsVerifyAgainstPinnedWitnesses(t *testing.T) {
	ed := newTestWitness(t, "witness.example/ed", false)
	ml := newTestWitness(t, "witness.example/ml", true)
	files := cosignedVector(t, ed, ml)

	_, r := checkFiles(t, files, nil, ed.verifier, ml.verifier)
	if r.Result != resultIntact {
		t.Fatalf("findings %+v", r.Findings)
	}
	want := []witnessCosig{{"witness.example/ed", 5}, {"witness.example/ml", 5}}
	if len(r.Cosigned) != 2 || r.Cosigned[0] != want[0] || r.Cosigned[1] != want[1] {
		t.Fatalf("cosigned %+v, want %+v", r.Cosigned, want)
	}
	if _, r := checkFiles(t, files, nil); r.Result != resultIntact || r.Cosigned != nil {
		t.Fatalf("without --witness: %s %+v %+v", r.Result, r.Findings, r.Cosigned)
	}
}

func TestCosigFindings(t *testing.T) {
	ed := newTestWitness(t, "witness.example/ed", false)
	ml := newTestWitness(t, "witness.example/ml", true)
	other := newTestWitness(t, "witness.example/other", false)
	tests := []struct {
		name      string
		tamper    func(t *testing.T, files map[string]string) map[string]string
		witnesses []crypto.NoteVerifier
		code      string
		seq       int64
	}{
		// the attacker re-signs checkpoint 5 with a key of their own; the witness line over the old checkpoint no longer verifies
		{"forged entry under an old cosig", func(t *testing.T, f map[string]string) map[string]string {
			return newAttacker(t).forge(t, f, 4)
		}, []crypto.NoteVerifier{ed.verifier}, codeBadCosig, 3},
		{"cosig files deleted", func(_ *testing.T, f map[string]string) map[string]string {
			delete(f, cosig3)
			delete(f, cosig5)
			return f
		}, []crypto.NoteVerifier{ed.verifier}, codeMissingCosig, noSeq},
		{"pinned witness never cosigned", func(_ *testing.T, f map[string]string) map[string]string {
			return f
		}, []crypto.NoteVerifier{other.verifier}, codeMissingCosig, noSeq},
		{"malformed cosig", func(_ *testing.T, f map[string]string) map[string]string {
			f[cosig3] = "not a signature line\n"
			return f
		}, nil, codeBadCosig, 0},
		{"cosig without its checkpoint", func(_ *testing.T, f map[string]string) map[string]string {
			f["checkpoints/9.cosig"] = f[cosig5]
			return f
		}, nil, codeUnexpectedFile, noSeq},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			files := tt.tamper(t, cosignedVector(t, ed, ml))
			_, r := checkFiles(t, files, nil, tt.witnesses...)
			wantFirst(t, r, tt.code, tt.seq)
		})
	}
}

func TestWitnessFlag(t *testing.T) {
	ed := newTestWitness(t, "witness.example/ed", false)
	ml := newTestWitness(t, "witness.example/ml", true)
	dir := writeTree(t, cosignedVector(t, ed, ml))
	if code, out, _ := runCLI(t, "check", dir, "--witness", ed.vkey, "--witness", ml.vkey); code != exitIntact || !strings.Contains(out, "witness.example/ml at size 5") {
		t.Fatalf("exit %d, out %s", code, out)
	}
	logKey := loadVector(t).Files["keys/ledger-ed25519.pub"]
	if code, out, _ := runCLI(t, "check", dir, "--json", "--witness", strings.TrimSpace(logKey)); code != exitError || !strings.Contains(out, codeInvalidKeys) {
		t.Fatalf("log key as witness: exit %d, out %s", code, out)
	}
}
