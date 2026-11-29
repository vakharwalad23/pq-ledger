package main

import (
	"cmp"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

// repo layout written by apps/ledger-worker core/repo-files.ts
const (
	keysPath         = "keys/keys.json"
	checkpointsDir   = "checkpoints"
	latestName       = "latest"
	cosigSuffix      = ".cosig"
	entriesDir       = "entries"
	entryPathPattern = `^entries/[0-9]{4}/[0-9]{2}/[0-9]{2}/(0|[1-9][0-9]*)-(0|[1-9][0-9]*)\.jsonl$`
	manifestVersion  = 1
	algMLDSA65       = "ML-DSA-65"
	algEd25519       = "Ed25519"
)

type manifestKey struct {
	Alg  string `json:"alg"`
	Vkey string `json:"vkey"`
}

type keysManifest struct {
	Version int           `json:"version"`
	Keys    []manifestKey `json:"keys"`
}

type repoCheckpoint struct {
	size uint64
	path string
	note string
	// previous checkpoint size: the first seq this checkpoint adds
	fromSeq uint64
	root    crypto.Hash
	valid   bool
}

type entryFile struct {
	path     string
	from, to uint64
}

type entryLine struct {
	Seq      *uint64         `json:"seq"`
	LeafHash string          `json:"leaf_hash"`
	Event    json.RawMessage `json:"event"`
}

type repoState struct {
	origin      string
	keys        []crypto.NoteVerifier
	witnesses   []crypto.NoteVerifier
	checkpoints []repoCheckpoint
	// checkpoints/<size>.cosig paths by size
	cosigPaths map[uint64]string
	cosigned   []witnessCosig
	// leaf hashes of the entries the replay accepted, in seq order
	leaves   []crypto.Hash
	findings []finding
}

// hybrid policy: a checkpoint counts only when a post-quantum and a classical trusted key both signed it
func requiredAlgorithms() []string {
	return []string{algMLDSA65, algEd25519}
}

func pubFile(alg string) string {
	if alg == algMLDSA65 {
		return "keys/ledger-mldsa65.pub"
	}
	return "keys/ledger-ed25519.pub"
}

// checkRepo trusts pinned keys when given, else every key in the repo's keys.json; .cosig lines from witnesses must verify
func checkRepo(fsys fs.FS, pinned, witnesses []crypto.NoteVerifier) (*repoState, error) {
	data, err := fs.ReadFile(fsys, keysPath)
	if err != nil {
		return nil, fail(codeInvalidKeys, "not a ledger repo: %w", err)
	}
	manifest, repoKeys, err := parseKeys(data)
	if err != nil {
		return nil, err
	}
	s := &repoState{keys: repoKeys, witnesses: witnesses, cosigPaths: map[uint64]string{}}
	if pinned != nil {
		s.keys = pinned
	}
	s.checkPubFiles(fsys, manifest)
	if err := s.loadCheckpoints(fsys); err != nil {
		return nil, err
	}
	if err := s.checkCosigs(fsys); err != nil {
		return nil, err
	}
	files, err := s.listEntryFiles(fsys)
	if err != nil {
		return nil, err
	}
	if err := s.replay(fsys, files); err != nil {
		return nil, err
	}
	return s, s.compareRoots()
}

func parseKeys(data []byte) ([]manifestKey, []crypto.NoteVerifier, error) {
	var m keysManifest
	if err := json.Unmarshal(data, &m); err != nil || m.Version != manifestVersion || len(m.Keys) == 0 {
		return nil, nil, fail(codeInvalidKeys, "keys.json is not a v%d manifest with keys", manifestVersion)
	}
	verifiers := make([]crypto.NoteVerifier, 0, len(m.Keys))
	for _, k := range m.Keys {
		v, err := crypto.VerifierFromVkey(k.Vkey)
		if err != nil {
			return nil, nil, fail(codeInvalidKeys, "keys.json: %w", err)
		}
		if v.Algorithm != k.Alg {
			return nil, nil, fail(codeInvalidKeys, "keys.json: key %s is %s, listed as %s", v.Name, v.Algorithm, k.Alg)
		}
		verifiers = append(verifiers, v)
	}
	return m.Keys, verifiers, nil
}

func verifyCheckpoint(note string, keys []crypto.NoteVerifier) (crypto.Checkpoint, []crypto.NoteVerifier, error) {
	v, err := crypto.VerifyNote(note, keys)
	if err != nil {
		return crypto.Checkpoint{}, nil, err
	}
	for _, alg := range requiredAlgorithms() {
		if !slices.ContainsFunc(v.Verified, func(k crypto.NoteVerifier) bool { return k.Algorithm == alg }) {
			return crypto.Checkpoint{}, nil, fmt.Errorf("%w: no %s signature from a trusted key", crypto.ErrInvalidSignature, alg)
		}
	}
	c, err := crypto.ParseCheckpoint(v.Text)
	return c, v.Verified, err
}

// keys.json is append-only, so the last entry per algorithm is the active key the .pub file must hold
func (s *repoState) checkPubFiles(fsys fs.FS, manifest []manifestKey) {
	for _, alg := range requiredAlgorithms() {
		active := ""
		for _, k := range manifest {
			if k.Alg == alg {
				active = k.Vkey
			}
		}
		path := pubFile(alg)
		data, err := fs.ReadFile(fsys, path)
		if err != nil || active == "" || string(data) != active+"\n" {
			s.add(fileFinding(codePubMismatch, path, fmt.Sprintf("does not hold the active %s key from keys.json", alg)))
		}
	}
}

func (s *repoState) loadCheckpoints(fsys fs.FS) error {
	dir, err := fs.ReadDir(fsys, checkpointsDir)
	if err != nil {
		return fail(codeReadFailed, "not a ledger repo: %w", err)
	}
	var latest *string
	for _, d := range dir {
		path := checkpointsDir + "/" + d.Name()
		if stem, ok := strings.CutSuffix(d.Name(), cosigSuffix); ok && d.Type().IsRegular() {
			if size, isSize := parseSize(stem); isSize {
				s.cosigPaths[size] = path
				continue
			}
		}
		size, isSize := parseSize(d.Name())
		if !d.Type().IsRegular() || (!isSize && d.Name() != latestName) {
			s.add(fileFinding(codeUnexpectedFile, path, "not written by the ledger"))
			continue
		}
		data, err := fs.ReadFile(fsys, path)
		if err != nil {
			return fail(codeReadFailed, "read %s: %w", path, err)
		}
		if !isSize {
			text := string(data)
			latest = &text
			continue
		}
		s.checkpoints = append(s.checkpoints, repoCheckpoint{size: size, path: path, note: string(data)})
	}
	slices.SortFunc(s.checkpoints, func(a, b repoCheckpoint) int { return cmp.Compare(a.size, b.size) })
	var prev uint64
	for i := range s.checkpoints {
		s.checkpoints[i].fromSeq, prev = prev, s.checkpoints[i].size
		s.verifyRepoCheckpoint(&s.checkpoints[i])
	}
	if len(s.checkpoints) == 0 || s.checkpoints[0].size != 0 {
		s.add(fileFinding(codeMissingCheckpoint, checkpointsDir+"/0", "every ledger starts with a signed empty checkpoint"))
	}
	switch {
	case latest == nil:
		s.add(fileFinding(codeMissingCheckpoint, checkpointsDir+"/"+latestName, "missing"))
	case len(s.checkpoints) > 0 && *latest != s.checkpoints[len(s.checkpoints)-1].note:
		s.add(fileFinding(codeLatestMismatch, checkpointsDir+"/"+latestName, "differs from the largest checkpoint"))
	}
	return nil
}

func (s *repoState) verifyRepoCheckpoint(c *repoCheckpoint) {
	cp, _, err := verifyCheckpoint(c.note, s.keys)
	switch {
	case err != nil:
		s.add(checkpointFinding(codeBadCheckpoint, *c, err.Error()))
	case cp.Size != c.size:
		s.add(checkpointFinding(codeSizeMismatch, *c, fmt.Sprintf("signed size is %d", cp.Size)))
	case s.origin != "" && cp.Origin != s.origin:
		s.add(checkpointFinding(codeOriginMismatch, *c, fmt.Sprintf("origin %q, ledger is %q", cp.Origin, s.origin)))
	default:
		s.origin = cp.Origin
		c.root, c.valid = cp.Root, true
	}
}

// a .cosig that does not verify over its checkpoint is reported on that checkpoint's range
func (s *repoState) checkCosigs(fsys fs.FS) error {
	latest := make([]*uint64, len(s.witnesses))
	for _, c := range s.checkpoints {
		path, ok := s.cosigPaths[c.size]
		if !ok {
			continue
		}
		delete(s.cosigPaths, c.size)
		data, err := fs.ReadFile(fsys, path)
		if err != nil {
			return fail(codeReadFailed, "read %s: %w", path, err)
		}
		signed, err := crypto.VerifyCosignatures(noteText(c.note), string(data), s.witnesses)
		if err != nil {
			c.path = path
			s.add(checkpointFinding(codeBadCosig, c, err.Error()))
			continue
		}
		for i, w := range s.witnesses {
			if slices.ContainsFunc(signed, func(v crypto.NoteVerifier) bool { return v.Name == w.Name && v.KeyID == w.KeyID }) {
				latest[i] = &c.size
			}
		}
	}
	orphans := slices.Sorted(maps.Values(s.cosigPaths))
	for _, path := range orphans {
		s.add(fileFinding(codeUnexpectedFile, path, "cosignatures for a checkpoint not in the repo"))
	}
	for i, w := range s.witnesses {
		if latest[i] == nil {
			s.add(fileFinding(codeMissingCosig, checkpointsDir, "no cosignature from witness "+w.Name))
			continue
		}
		s.cosigned = append(s.cosigned, witnessCosig{Witness: w.Name, Size: *latest[i]})
	}
	return nil
}

// signed-note text: everything up to and including the newline before the blank line
func noteText(note string) string {
	return note[:strings.LastIndex(note, "\n\n")+1]
}

// checkpoint 0 covers no entries, so its findings carry no seq
func checkpointFinding(code string, c repoCheckpoint, message string) finding {
	if c.size == 0 {
		return fileFinding(code, c.path, message)
	}
	return rangeFinding(code, c.fromSeq, c.size-1, c.path, message)
}

func (s *repoState) listEntryFiles(fsys fs.FS) ([]entryFile, error) {
	if _, err := fs.Stat(fsys, entriesDir); errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	pattern := regexp.MustCompile(entryPathPattern)
	var files []entryFile
	err := fs.WalkDir(fsys, entriesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		m := pattern.FindStringSubmatch(path)
		if m == nil || !d.Type().IsRegular() {
			s.add(fileFinding(codeUnexpectedFile, path, "not written by the ledger"))
			return nil
		}
		from, okFrom := parseSize(m[1])
		to, okTo := parseSize(m[2])
		if !okFrom || !okTo || from > to {
			s.add(fileFinding(codeUnexpectedFile, path, "not a valid seq range"))
			return nil
		}
		files = append(files, entryFile{path: path, from: from, to: to})
		return nil
	})
	if err != nil {
		return nil, fail(codeReadFailed, "read %s: %w", entriesDir, err)
	}
	slices.SortFunc(files, func(a, b entryFile) int {
		return cmp.Or(cmp.Compare(a.from, b.from), cmp.Compare(a.to, b.to))
	})
	return files, nil
}

// stops at the first bad entry: no later seq can be placed in the tree
func (s *repoState) replay(fsys fs.FS, files []entryFile) error {
	for _, f := range files {
		next := uint64(len(s.leaves))
		if f.from > next {
			s.add(seqFinding(codeSeqGap, next, f.path, fmt.Sprintf("no entry %d; next file starts at %d", next, f.from)))
			return nil
		}
		if f.from < next {
			s.add(seqFinding(codeSeqDuplicate, f.from, f.path, fmt.Sprintf("seq %d is already in an earlier file", f.from)))
			return nil
		}
		data, err := fs.ReadFile(fsys, f.path)
		if err != nil {
			return fail(codeReadFailed, "read %s: %w", f.path, err)
		}
		for line := range strings.SplitSeq(strings.TrimSuffix(string(data), "\n"), "\n") {
			if !s.replayLine(f, line) {
				return nil
			}
		}
		if got := uint64(len(s.leaves)); got != f.to+1 {
			s.add(seqFinding(codeSeqGap, got, f.path, fmt.Sprintf("file ends before seq %d", f.to)))
			return nil
		}
	}
	s.checkSealed()
	return nil
}

func (s *repoState) replayLine(f entryFile, line string) bool {
	seq := uint64(len(s.leaves))
	var e entryLine
	if err := json.Unmarshal([]byte(line), &e); err != nil || e.Seq == nil {
		s.add(seqFinding(codeBadEntry, seq, f.path, "not an entry line"))
		return false
	}
	switch {
	case *e.Seq > seq:
		s.add(seqFinding(codeSeqGap, seq, f.path, fmt.Sprintf("expected seq %d, found %d", seq, *e.Seq)))
		return false
	case *e.Seq < seq:
		s.add(seqFinding(codeSeqDuplicate, *e.Seq, f.path, fmt.Sprintf("seq %d appears again after %d", *e.Seq, seq-1)))
		return false
	case seq > f.to:
		s.add(seqFinding(codeBadEntry, seq, f.path, fmt.Sprintf("seq outside the file's range %d-%d", f.from, f.to)))
		return false
	}
	leaf, ok := decodeHash(e.LeafHash)
	if !ok {
		s.add(seqFinding(codeBadEntry, seq, f.path, "leaf_hash is not a base64 SHA-256 hash"))
		return false
	}
	if e.Event != nil {
		canonical, err := crypto.CanonicalJSON(e.Event)
		if err != nil {
			s.add(seqFinding(codeBadEntry, seq, f.path, "event is not canonicalizable JSON"))
			return false
		}
		if crypto.LeafHash(canonical) != leaf {
			s.add(seqFinding(codeLeafMismatch, seq, f.path, "event does not hash to leaf_hash"))
			return false
		}
	}
	s.leaves = append(s.leaves, leaf)
	return true
}

// every entry must be under a checkpoint and every checkpointed entry present
func (s *repoState) checkSealed() {
	held, signed := uint64(len(s.leaves)), s.latestSize()
	switch {
	case signed > held:
		s.add(rangeFinding(codeMissingEntries, held, signed-1, "", fmt.Sprintf("checkpoints cover %d entries, repo holds %d", signed, held)))
	case signed < held:
		s.add(rangeFinding(codeUnsealedEntries, signed, held-1, "", "entries not covered by any checkpoint"))
	}
}

// consistency between checkpoints follows: every root is recomputed from one leaf sequence
func (s *repoState) compareRoots() error {
	var sizes []uint64
	for _, c := range s.checkpoints {
		if c.valid && c.size <= uint64(len(s.leaves)) {
			sizes = append(sizes, c.size)
		}
	}
	roots, err := rootsAt(s.leaves, sizes)
	if err != nil {
		return err
	}
	for _, c := range s.checkpoints {
		if root, ok := roots[c.size]; ok && c.valid && root != c.root {
			s.add(checkpointFinding(codeRootMismatch, c, "signed root differs from the root of the entries"))
		}
	}
	return nil
}

func (s *repoState) latestSize() uint64 {
	if len(s.checkpoints) == 0 {
		return 0
	}
	return s.checkpoints[len(s.checkpoints)-1].size
}

func (s *repoState) add(f finding) {
	s.findings = append(s.findings, f)
}

// one frontier pass up to the largest wanted size
func rootsAt(leaves []crypto.Hash, sizes []uint64) (map[uint64]crypto.Hash, error) {
	roots := make(map[uint64]crypto.Hash, len(sizes))
	if len(sizes) == 0 {
		return roots, nil
	}
	last := slices.Max(sizes)
	if last > uint64(len(leaves)) {
		return nil, fail(codeInternal, "root at %d asked from %d leaves", last, len(leaves))
	}
	want := make(map[uint64]bool, len(sizes))
	for _, size := range sizes {
		want[size] = true
	}
	var f crypto.Frontier
	for {
		if want[f.Size] {
			root, err := crypto.FrontierRoot(f)
			if err != nil {
				return nil, err
			}
			roots[f.Size] = root
		}
		if f.Size == last {
			return roots, nil
		}
		var err error
		if f, err = crypto.AppendLeaf(f, leaves[f.Size]); err != nil {
			return nil, err
		}
	}
}

// decimal, no leading zeros, as the ledger writes sizes and seqs
func parseSize(text string) (uint64, bool) {
	n, err := strconv.ParseUint(text, 10, 64)
	return n, err == nil && strconv.FormatUint(n, 10) == text
}

// strict: the round trip rejects every non-canonical encoding
func decodeHash(text string) (crypto.Hash, bool) {
	b, err := base64.StdEncoding.DecodeString(text)
	if err != nil || len(b) != len(crypto.Hash{}) || base64.StdEncoding.EncodeToString(b) != text {
		return crypto.Hash{}, false
	}
	return crypto.Hash(b), true
}

func encodeHash(h crypto.Hash) string {
	return base64.StdEncoding.EncodeToString(h[:])
}
