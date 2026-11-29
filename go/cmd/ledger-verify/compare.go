package main

import (
	"fmt"
	"strings"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

// U+2014 em dash + space as UTF-8 bytes, the signed-note signature line prefix (go/crypto note.go)
const signaturePrefix = "\xe2\x80\x94 "

// extractNote finds a signed note in a bare note file or a saved witness email: text lines, a blank line, signature lines
func extractNote(text string) (string, error) {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	for i := 1; i < len(lines); i++ {
		if lines[i-1] != "" || !strings.HasPrefix(lines[i], signaturePrefix) {
			continue
		}
		textEnd := i - 1
		start := textEnd
		for start > 0 && lines[start-1] != "" {
			start--
		}
		if start == textEnd {
			continue
		}
		end := i
		for end < len(lines) && strings.HasPrefix(lines[end], signaturePrefix) {
			end++
		}
		return strings.Join(lines[start:textEnd], "\n") + "\n\n" + strings.Join(lines[i:end], "\n") + "\n", nil
	}
	return "", fail(codeInvalidCheckpoint, "no signed note found: expected checkpoint lines, a blank line, then signature lines")
}

// compareHeld checks a checkpoint held outside the repo (witness email) against the replayed entries
func compareHeld(s *repoState, note string) (*heldCheckpoint, error) {
	cp, signers, err := verifyCheckpoint(note, s.keys)
	if err != nil {
		return nil, fail(codeInvalidCheckpoint, "held checkpoint: %w (if keys.json was replaced, pass --keys with the keys that signed it)", err)
	}
	if s.origin != "" && cp.Origin != s.origin {
		return nil, fail(codeInvalidCheckpoint, "held checkpoint is for %q, repo is %q", cp.Origin, s.origin)
	}
	held := &heldCheckpoint{Size: cp.Size, Root: encodeHash(cp.Root)}
	for _, v := range signers {
		held.SignedBy = append(held.SignedBy, fmt.Sprintf("%s (%s)", v.Name, v.Algorithm))
	}
	proven := uint64(len(s.leaves))
	if cp.Size > proven {
		s.add(rangeFinding(codeHeldBeyondRepo, proven, cp.Size-1, "", fmt.Sprintf("repo proves %d of the %d entries in the held checkpoint", proven, cp.Size)))
		return held, nil
	}
	sizes := []uint64{cp.Size}
	for _, c := range s.checkpoints {
		if c.valid && c.size <= cp.Size {
			sizes = append(sizes, c.size)
		}
	}
	roots, err := rootsAt(s.leaves, sizes)
	if err != nil {
		return nil, err
	}
	if roots[cp.Size] == cp.Root {
		held.Match = true
		return held, nil
	}
	if cp.Size == 0 {
		s.add(fileFinding(codeHeldMismatch, "", "held checkpoint has a non-empty root at size 0"))
		return held, nil
	}
	s.add(rangeFinding(codeHeldMismatch, anchorSize(s, roots, signers, cp.Size), cp.Size-1, "",
		"entries differ from the held checkpoint; earlier entries match a repo checkpoint signed by the held checkpoint's keys"))
	return held, nil
}

// one root cannot name the changed leaf; the largest repo checkpoint the held keys signed and the entries still match bounds it
func anchorSize(s *repoState, roots map[uint64]crypto.Hash, signers []crypto.NoteVerifier, heldSize uint64) uint64 {
	var anchor uint64
	for _, c := range s.checkpoints {
		if !c.valid || c.size > heldSize || roots[c.size] != c.root {
			continue
		}
		if _, err := crypto.VerifyNote(c.note, signers); err == nil {
			anchor = c.size
		}
	}
	return anchor
}
