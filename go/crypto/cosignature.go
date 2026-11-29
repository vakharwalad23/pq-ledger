package crypto

import (
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"slices"
	"strconv"

	"github.com/cloudflare/circl/sign/mldsa/mldsa44"
)

const (
	sigTypeCosigEd25519 = "\x04"
	sigTypeCosigMLDSA44 = "\x06"
	cosigTimestampSize  = 8
	maxCosigTimestamp   = 1<<63 - 1
	maxCosigField       = 255
	cosigEd25519Header  = "cosignature/v1\ntime "
	cosigSubtreeLabel   = "subtree/v1\n\x00"
)

type cosigAlgorithm struct {
	name        string
	sigType     string
	newVerifier func(name string, publicKey []byte) (verifyFunc, error)
}

// a function, not a package var, so the table cannot be mutated
func cosigAlgorithms() []cosigAlgorithm {
	return []cosigAlgorithm{
		{name: "Ed25519-cosignature", sigType: sigTypeCosigEd25519, newVerifier: ed25519CosigVerifier},
		{name: "ML-DSA-44-cosignature", sigType: sigTypeCosigMLDSA44, newVerifier: mldsa44CosigVerifier},
	}
}

// CosignerFromVkey takes a witness vkey of type 0x04 (Ed25519) or 0x06 (ML-DSA-44); VerifyNote over checkpoint + cosig lines checks its tlog-cosignature lines.
func CosignerFromVkey(vkey string) (NoteVerifier, error) {
	name, idHex, typed, err := parseVkey(vkey)
	if err != nil {
		return NoteVerifier{}, err
	}
	i := slices.IndexFunc(cosigAlgorithms(), func(a cosigAlgorithm) bool {
		return len(typed) > 0 && string(typed[:1]) == a.sigType
	})
	if i < 0 {
		return NoteVerifier{}, errorf(ErrInvalidKey, "%s: not an Ed25519 or ML-DSA-44 cosignature key", name)
	}
	alg := cosigAlgorithms()[i]
	publicKey := typed[len(alg.sigType):]
	id := keyID(name, alg.sigType, publicKey)
	if hex.EncodeToString(id[:]) != idHex {
		return NoteVerifier{}, errorf(ErrInvalidKey, "key id %s does not match key", idHex)
	}
	verify, err := alg.newVerifier(name, publicKey)
	if err != nil {
		return NoteVerifier{}, err
	}
	return NoteVerifier{Name: name, KeyID: id, Algorithm: alg.name, verify: verify}, nil
}

// VerifyCosignatures checks the signature lines of a .cosig file against a checkpoint text and returns the witnesses that signed it; none is not an error.
func VerifyCosignatures(checkpoint, cosigs string, witnesses []NoteVerifier) ([]NoteVerifier, error) {
	v, err := verifyKnownSignatures(checkpoint+"\n"+cosigs, witnesses)
	return v.Verified, err
}

// Ed25519 cosignatures cover every checkpoint line, extensions included
func ed25519CosigVerifier(_ string, publicKey []byte) (verifyFunc, error) {
	verify, err := ed25519Verifier(publicKey)
	if err != nil {
		return nil, err
	}
	return func(text, signature []byte) bool {
		timestamp, sig, ok := splitCosignature(signature)
		if !ok {
			return false
		}
		header := cosigEd25519Header + strconv.FormatUint(timestamp, 10) + "\n"
		return verify(slices.Concat([]byte(header), text), sig)
	}, nil
}

// ML-DSA-44 cosignatures cover origin, size and root only, and bind the cosigner name
func mldsa44CosigVerifier(name string, publicKey []byte) (verifyFunc, error) {
	var pk mldsa44.PublicKey
	if err := pk.UnmarshalBinary(publicKey); err != nil {
		return nil, fmt.Errorf("%w: ML-DSA-44 public key: %w", ErrInvalidKey, err)
	}
	return func(text, signature []byte) bool {
		timestamp, sig, ok := splitCosignature(signature)
		if !ok {
			return false
		}
		c, err := ParseCheckpoint(string(text))
		if err != nil || len(name) > maxCosigField || len(c.Origin) > maxCosigField {
			return false
		}
		return mldsa44.Verify(&pk, cosignedSubtree(name, timestamp, c), nil, sig)
	}, nil
}

// TLS presentation encoding of tlog-cosignature CosignedSubtree for a checkpoint: start 0, end = size
func cosignedSubtree(name string, timestamp uint64, c Checkpoint) []byte {
	m := []byte(cosigSubtreeLabel)
	m = append(m, byte(len(name)))
	m = append(m, name...)
	m = binary.BigEndian.AppendUint64(m, timestamp)
	m = append(m, byte(len(c.Origin)))
	m = append(m, c.Origin...)
	m = binary.BigEndian.AppendUint64(m, 0)
	m = binary.BigEndian.AppendUint64(m, c.Size)
	return append(m, c.Root[:]...)
}

func splitCosignature(signature []byte) (uint64, []byte, bool) {
	if len(signature) <= cosigTimestampSize {
		return 0, nil, false
	}
	timestamp := binary.BigEndian.Uint64(signature)
	return timestamp, signature[cosigTimestampSize:], timestamp <= maxCosigTimestamp
}
