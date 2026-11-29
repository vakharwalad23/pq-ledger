package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"maps"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/cloudflare/circl/sign/mldsa/mldsa65"
	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

const (
	repoVectorPath = "../../../testdata/vectors/repo.json"
	noteVectorPath = "../../../testdata/vectors/signed-note.json"
	firstSeal      = "entries/2026/11/28/0-2.jsonl"
	secondSeal     = "entries/2026/11/29/3-4.jsonl"
	checkpoint3    = "checkpoints/3"
	checkpoint5    = "checkpoints/5"
	latest         = "checkpoints/latest"
	noSeq          = -1
	forgedData     = `{"forged":true}`
)

type repoVector struct {
	Origin   string            `json:"origin"`
	Files    map[string]string `json:"files"`
	Payloads string            `json:"payloads"`
}

func loadVector(t *testing.T) repoVector {
	t.Helper()
	data, err := os.ReadFile(repoVectorPath)
	if err != nil {
		t.Fatal(err)
	}
	var v repoVector
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func toFS(files map[string]string) fstest.MapFS {
	fsys := fstest.MapFS{}
	for path, content := range files {
		fsys[path] = &fstest.MapFile{Data: []byte(content)}
	}
	return fsys
}

func splitLines(text string) []string {
	return strings.Split(strings.TrimSuffix(text, "\n"), "\n")
}

func joinLines(lines []string) string {
	return strings.Join(lines, "\n") + "\n"
}

func vectorKeys(t *testing.T, v repoVector) []crypto.NoteVerifier {
	t.Helper()
	_, keys, err := parseKeys([]byte(v.Files[keysPath]))
	if err != nil {
		t.Fatal(err)
	}
	return keys
}

func vectorLeaves(t *testing.T, files map[string]string) []crypto.Hash {
	t.Helper()
	var leaves []crypto.Hash
	for _, line := range append(splitLines(files[firstSeal]), splitLines(files[secondSeal])...) {
		var e entryLine
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			t.Fatal(err)
		}
		leaf, ok := decodeHash(e.LeafHash)
		if !ok {
			t.Fatalf("bad leaf in %s", line)
		}
		leaves = append(leaves, leaf)
	}
	return leaves
}

func checkFiles(t *testing.T, files map[string]string, pinned []crypto.NoteVerifier, witnesses ...crypto.NoteVerifier) (*repoState, report) {
	t.Helper()
	s, err := checkRepo(toFS(files), pinned, witnesses)
	if err != nil {
		t.Fatal(err)
	}
	r := repoReport("repo", s)
	r.finish(nil)
	return s, r
}

func wantFirst(t *testing.T, r report, code string, seq int64) {
	t.Helper()
	if r.Result != resultTampered || len(r.Findings) == 0 {
		t.Fatalf("result %s, findings %+v; want tampered", r.Result, r.Findings)
	}
	got := r.Findings[0]
	if got.Code != code {
		t.Fatalf("first finding %+v, want code %s", got, code)
	}
	if seq == noSeq {
		if got.Seq != nil {
			t.Fatalf("finding %+v has seq, want none", got)
		}
		return
	}
	if got.Seq == nil || *got.Seq != uint64(seq) || r.FirstBadSeq == nil || *r.FirstBadSeq != uint64(seq) {
		t.Fatalf("finding %+v, first bad seq %v; want seq %d", got, r.FirstBadSeq, seq)
	}
}

func signers(t *testing.T, name string, jwks ...[]byte) []crypto.NoteSigner {
	t.Helper()
	var out []crypto.NoteSigner
	for _, jwk := range jwks {
		s, err := crypto.SignerFromJWK(name, jwk)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

// the signed-note.json test keys that signed the repo vector
func vectorSigners(t *testing.T) []crypto.NoteSigner {
	t.Helper()
	data, err := os.ReadFile(noteVectorPath)
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		JWK struct {
			Name string `json:"name"`
			Keys []struct {
				JWK json.RawMessage `json:"jwk"`
			} `json:"keys"`
		} `json:"jwk"`
	}
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	var jwks [][]byte
	for _, k := range v.JWK.Keys {
		jwks = append(jwks, k.JWK)
	}
	return signers(t, v.JWK.Name, jwks...)
}

type attacker struct {
	signers []crypto.NoteSigner
	keys    []map[string]string
}

// a full hybrid key pair the attacker controls, appended to keys.json as a rotation would
func newAttacker(t *testing.T) attacker {
	t.Helper()
	const name = "attacker.example"
	edSeed := bytes.Repeat([]byte{7}, ed25519.SeedSize)
	edPub := ed25519.NewKeyFromSeed(edSeed).Public().(ed25519.PublicKey)
	var mlSeed [mldsa65.SeedSize]byte
	copy(mlSeed[:], bytes.Repeat([]byte{9}, mldsa65.SeedSize))
	mlPub, _ := mldsa65.NewKeyFromSeed(&mlSeed)
	b64url := base64.RawURLEncoding.EncodeToString
	edJWK := []byte(`{"kty":"OKP","crv":"Ed25519","x":"` + b64url(edPub) + `","d":"` + b64url(edSeed) + `"}`)
	mlJWK := []byte(`{"kty":"AKP","alg":"ML-DSA-65","pub":"` + b64url(mlPub.Bytes()) + `","priv":"` + b64url(mlSeed[:]) + `"}`)
	a := attacker{signers: signers(t, name, mlJWK, edJWK)}
	typed := map[string][]byte{
		algMLDSA65: append([]byte("\xffML-DSA-65"), mlPub.Bytes()...),
		algEd25519: append([]byte{0x01}, edPub...),
	}
	for _, s := range a.signers {
		id := hex.EncodeToString(s.KeyID[:])
		a.keys = append(a.keys, map[string]string{
			"name": name, "alg": s.Algorithm, "key_id": id,
			"vkey":       name + "+" + id + "+" + base64.StdEncoding.EncodeToString(typed[s.Algorithm]),
			"created_at": "2026-11-29T00:00:00.000Z", "valid_from": "2026-11-29T00:00:00.000Z",
		})
	}
	return a
}

func signCheckpoint(t *testing.T, origin string, leaves []crypto.Hash, signers []crypto.NoteSigner) string {
	t.Helper()
	text, err := crypto.EncodeCheckpoint(crypto.Checkpoint{Origin: origin, Size: uint64(len(leaves)), Root: crypto.MerkleRoot(leaves)})
	if err != nil {
		t.Fatal(err)
	}
	note, err := crypto.SignNote(text, signers)
	if err != nil {
		t.Fatal(err)
	}
	return note
}

// forge rewrites the event data at seq (leaf recomputed), re-signs every later checkpoint and trusts the attacker's key
func (a attacker) forge(t *testing.T, files map[string]string, seq uint64) map[string]string {
	t.Helper()
	s, err := checkRepo(toFS(files), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	files = maps.Clone(files)
	leaves := slices.Clone(s.leaves)
	leaves[seq] = forgeEntry(t, files, seq)
	for _, c := range s.checkpoints {
		if c.size > seq {
			files[c.path] = signCheckpoint(t, s.origin, leaves[:c.size], a.signers)
		}
	}
	files[latest] = files[s.checkpoints[len(s.checkpoints)-1].path]
	a.trust(t, files)
	return files
}

// forgeEntry swaps the event data of entry seq in files and returns the entry's new leaf
func forgeEntry(t *testing.T, files map[string]string, seq uint64) crypto.Hash {
	t.Helper()
	for path, content := range files {
		if !strings.HasPrefix(path, entriesDir+"/") {
			continue
		}
		lines := splitLines(content)
		for i, line := range lines {
			var entry map[string]json.RawMessage
			if err := json.Unmarshal([]byte(line), &entry); err != nil {
				t.Fatal(err)
			}
			if string(entry["seq"]) != strconv.FormatUint(seq, 10) {
				continue
			}
			// an entry without an event carries only its leaf, so any leaf replays
			leaf := crypto.LeafHash([]byte(forgedData))
			if raw, ok := entry["event"]; ok {
				var event map[string]json.RawMessage
				if err := json.Unmarshal(raw, &event); err != nil {
					t.Fatal(err)
				}
				event["data"] = json.RawMessage(forgedData)
				eventJSON := canonical(t, event)
				leaf = crypto.LeafHash(eventJSON)
				entry["event"] = eventJSON
			}
			entry["leaf_hash"] = json.RawMessage(strconv.Quote(encodeHash(leaf)))
			lines[i] = string(canonical(t, entry))
			files[path] = joinLines(lines)
			return leaf
		}
	}
	t.Fatalf("no entry with seq %d", seq)
	return crypto.Hash{}
}

func canonical(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	out, err := crypto.CanonicalJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// trust adds the attacker's keys to keys.json and swaps the pub files, as a rotation would
func (a attacker) trust(t *testing.T, files map[string]string) {
	t.Helper()
	var manifest struct {
		Version int                 `json:"version"`
		Keys    []map[string]string `json:"keys"`
	}
	if err := json.Unmarshal([]byte(files[keysPath]), &manifest); err != nil {
		t.Fatal(err)
	}
	manifest.Keys = append(manifest.Keys, a.keys...)
	out, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	files[keysPath] = string(out) + "\n"
	for _, k := range a.keys {
		files[pubFile(k["alg"])] = k["vkey"] + "\n"
	}
}

func TestCheckIntactVector(t *testing.T) {
	v := loadVector(t)
	s, r := checkFiles(t, v.Files, nil)
	if r.Result != resultIntact || len(r.Findings) != 0 {
		t.Fatalf("findings %+v", r.Findings)
	}
	if s.origin != v.Origin || r.Size != 5 || r.Checkpoints != 3 || len(s.leaves) != 5 {
		t.Fatalf("origin %q size %d checkpoints %d leaves %d", s.origin, r.Size, r.Checkpoints, len(s.leaves))
	}
}

func TestCheckTampered(t *testing.T) {
	v := loadVector(t)
	leaves := vectorLeaves(t, v.Files)
	tests := []struct {
		name   string
		tamper func(files map[string]string)
		code   string
		seq    int64
	}{
		{"edited entry", func(f map[string]string) {
			f[firstSeal] = strings.Replace(f[firstSeal], `"to":"pro"`, `"to":"max"`, 1)
		}, codeLeafMismatch, 1},
		{"deleted entry", func(f map[string]string) {
			lines := splitLines(f[firstSeal])
			f[firstSeal] = joinLines(slices.Delete(lines, 1, 2))
		}, codeSeqGap, 1},
		{"reordered entries", func(f map[string]string) {
			lines := splitLines(f[firstSeal])
			lines[0], lines[1] = lines[1], lines[0]
			f[firstSeal] = joinLines(lines)
		}, codeSeqGap, 0},
		{"duplicated entry", func(f map[string]string) {
			lines := splitLines(f[firstSeal])
			f[firstSeal] = joinLines(append(lines[:2:2], lines[1], lines[2]))
		}, codeSeqDuplicate, 1},
		{"forged checkpoint", func(f map[string]string) {
			lines := strings.Split(f[checkpoint3], "\n")
			lines[2] = strings.Split(f[checkpoint5], "\n")[2]
			f[checkpoint3] = strings.Join(lines, "\n")
		}, codeBadCheckpoint, 0},
		{"edited hash_only leaf", func(f map[string]string) {
			f[secondSeal] = strings.Replace(f[secondSeal], encodeHash(leaves[3]), encodeHash(leaves[4]), 1)
		}, codeRootMismatch, 3},
		{"deleted seal file", func(f map[string]string) {
			delete(f, secondSeal)
		}, codeMissingEntries, 3},
		{"deleted checkpoint", func(f map[string]string) {
			delete(f, checkpoint5)
			f[latest] = f[checkpoint3]
		}, codeUnsealedEntries, 3},
		{"overlapping files", func(f map[string]string) {
			f["entries/2026/11/29/2-4.jsonl"] = f[secondSeal]
		}, codeSeqDuplicate, 2},
		{"latest not the largest", func(f map[string]string) {
			f[latest] = f[checkpoint3]
		}, codeLatestMismatch, noSeq},
		{"unexpected file", func(f map[string]string) {
			f["checkpoints/5.bak"] = "x"
		}, codeUnexpectedFile, noSeq},
		{"stale pub file", func(f map[string]string) {
			f[pubFile(algEd25519)] = "x\n"
		}, codePubMismatch, noSeq},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			files := maps.Clone(v.Files)
			tt.tamper(files)
			_, r := checkFiles(t, files, nil)
			wantFirst(t, r, tt.code, tt.seq)
		})
	}
}

func TestCheckRequiresBothAlgorithms(t *testing.T) {
	v := loadVector(t)
	files := maps.Clone(v.Files)
	// drop the ML-DSA-65 line (~4.4 KB; Ed25519 lines are ~100 B): Ed25519 alone is a downgrade
	note := files[checkpoint3]
	lines := splitLines(note)
	files[checkpoint3] = joinLines(slices.DeleteFunc(lines, func(l string) bool {
		return strings.HasPrefix(l, signaturePrefix) && len(l) > 1000
	}))
	_, r := checkFiles(t, files, nil)
	wantFirst(t, r, codeBadCheckpoint, 0)
	if !strings.Contains(r.Findings[0].Message, algMLDSA65) {
		t.Fatalf("message %q", r.Findings[0].Message)
	}
}

func TestCompareHeld(t *testing.T) {
	v := loadVector(t)
	for _, path := range []string{checkpoint3, checkpoint5} {
		s, _ := checkFiles(t, v.Files, nil)
		held, err := compareHeld(s, v.Files[path])
		if err != nil || !held.Match || len(s.findings) != 0 {
			t.Fatalf("%s: held %+v err %v findings %+v", path, held, err, s.findings)
		}
	}
}

func TestCompareRollback(t *testing.T) {
	v := loadVector(t)
	files := maps.Clone(v.Files)
	delete(files, secondSeal)
	delete(files, checkpoint5)
	files[latest] = files[checkpoint3]
	s, r := checkFiles(t, files, nil)
	if r.Result != resultIntact {
		t.Fatalf("rolled-back repo alone should check intact: %+v", r.Findings)
	}
	held, err := compareHeld(s, v.Files[checkpoint5])
	if err != nil || held.Match {
		t.Fatalf("held %+v err %v", held, err)
	}
	r = repoReport("repo", s)
	r.finish(nil)
	wantFirst(t, r, codeHeldBeyondRepo, 3)
}

func TestForcePush(t *testing.T) {
	v := loadVector(t)
	a := newAttacker(t)
	for _, tt := range []struct {
		seq    uint64
		anchor int64
	}{{3, 3}, {1, 0}} {
		files := a.forge(t, v.Files, tt.seq)
		if _, r := checkFiles(t, files, nil); r.Result != resultIntact {
			t.Fatalf("seq %d: attacker-trusted repo should check intact: %+v", tt.seq, r.Findings)
		}
		_, pinned := checkFiles(t, files, vectorKeys(t, v))
		wantFirst(t, pinned, codeBadCheckpoint, tt.anchor)

		s, _ := checkFiles(t, files, nil)
		held, err := compareHeld(s, v.Files[checkpoint5])
		if err != nil || held.Match {
			t.Fatalf("seq %d: held %+v err %v", tt.seq, held, err)
		}
		r := repoReport("repo", s)
		r.finish(nil)
		wantFirst(t, r, codeHeldMismatch, tt.anchor)
		if to := r.Findings[0].ToSeq; to == nil || *to != 4 {
			t.Fatalf("seq %d: range ends at %v, want 4", tt.seq, to)
		}
	}
}

func TestCompareHeldErrors(t *testing.T) {
	v := loadVector(t)
	otherOrigin := signCheckpoint(t, "example.com/ledger/v1/other", nil, vectorSigners(t))
	forged := strings.Replace(v.Files[checkpoint5], "\n5\n", "\n4\n", 1)
	for name, note := range map[string]string{"other origin": otherOrigin, "forged": forged} {
		s, _ := checkFiles(t, v.Files, nil)
		if _, err := compareHeld(s, note); errorCode(err) != codeInvalidCheckpoint {
			t.Fatalf("%s: err %v", name, err)
		}
	}
}

func TestExtractNote(t *testing.T) {
	v := loadVector(t)
	note := v.Files[checkpoint5]
	email := "You are a witness for ledger acct_42.\n\nEntries: 5\n\nSigned checkpoint (from the first line to the last signature line):\n\n" +
		note + "\nTo verify:\n1. Save the signed checkpoint above.\n"
	for name, text := range map[string]string{
		"bare note":  note,
		"email":      email,
		"crlf email": strings.ReplaceAll(email, "\n", "\r\n"),
	} {
		got, err := extractNote(text)
		if err != nil || got != note {
			t.Fatalf("%s: got %q err %v", name, got, err)
		}
	}
	if _, err := extractNote("no note here\n\njust text\n"); errorCode(err) != codeInvalidCheckpoint {
		t.Fatalf("err %v", err)
	}
}
