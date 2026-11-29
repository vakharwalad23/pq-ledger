package crypto

import (
	"encoding/base64"
	"strconv"
	"strings"
	"unicode/utf8"
)

// ponytail: same 2^53-1 size cap as crypto-ts (JS number); lift in both ports if an entity ever nears it
const maxCheckpointSize = 1<<53 - 1

// Checkpoint is a C2SP tlog-checkpoint note body.
type Checkpoint struct {
	Origin     string
	Size       uint64
	Root       Hash
	Extensions []string
}

func EncodeCheckpoint(c Checkpoint) (string, error) {
	if c.Size > maxCheckpointSize {
		return "", errorf(ErrInvalidCheckpoint, "size %d above 2^53-1", c.Size)
	}
	lines := append([]string{
		c.Origin,
		strconv.FormatUint(c.Size, 10),
		base64.StdEncoding.EncodeToString(c.Root[:]),
	}, c.Extensions...)
	for _, line := range lines {
		if err := checkCheckpointLine(line); err != nil {
			return "", err
		}
	}
	return strings.Join(lines, "\n") + "\n", nil
}

func ParseCheckpoint(text string) (Checkpoint, error) {
	body, ok := strings.CutSuffix(text, "\n")
	if !ok {
		return Checkpoint{}, errorf(ErrInvalidCheckpoint, "checkpoint must end with a newline")
	}
	lines := strings.Split(body, "\n")
	for _, line := range lines {
		if err := checkCheckpointLine(line); err != nil {
			return Checkpoint{}, err
		}
	}
	if len(lines) < 3 {
		return Checkpoint{}, errorf(ErrInvalidCheckpoint, "checkpoint needs origin, size and root lines")
	}
	size, err := strconv.ParseUint(lines[1], 10, 64)
	// the round trip rejects leading zeros, which ParseUint accepts
	if err != nil || strconv.FormatUint(size, 10) != lines[1] || size > maxCheckpointSize {
		return Checkpoint{}, errorf(ErrInvalidCheckpoint, "malformed size %q", lines[1])
	}
	raw, err := decodeBase64(lines[2])
	if err != nil {
		return Checkpoint{}, err
	}
	root, err := hashFromBytes(raw)
	if err != nil {
		return Checkpoint{}, err
	}
	return Checkpoint{Origin: lines[0], Size: size, Root: root, Extensions: lines[3:]}, nil
}

// signed-note text bans ASCII control characters and needs valid UTF-8; checkpoint lines must also be non-empty
func checkCheckpointLine(line string) error {
	if line == "" || !utf8.ValidString(line) || strings.ContainsFunc(line, isControl) {
		return errorf(ErrInvalidCheckpoint, "empty line or control character in %q", line)
	}
	return nil
}

func isControl(r rune) bool {
	return r < 0x20 || r == 0x7f
}
