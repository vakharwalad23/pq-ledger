package crypto

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	// U+2014 em dash as UTF-8 bytes, keeping the source ASCII
	signaturePrefix    = "\xe2\x80\x94 "
	signatureSeparator = "\n\n"
	// bounds verification work on untrusted notes; same cap as Go x/mod/sumdb/note
	maxSignatures = 100
)

// NoteSigner signs C2SP signed notes; only SignerFromJWK builds a usable one.
type NoteSigner struct {
	Name      string
	KeyID     [keyIDLength]byte
	Algorithm string
	sign      signFunc
}

// NoteVerifier checks one key's signatures; only VerifierFromVkey builds a usable one.
type NoteVerifier struct {
	Name      string
	KeyID     [keyIDLength]byte
	Algorithm string
	verify    verifyFunc
}

type VerifiedNote struct {
	Text     string
	Verified []NoteVerifier
}

type signatureLine struct {
	name      string
	keyID     [keyIDLength]byte
	signature []byte
}

// SignerFromJWK takes a Web Crypto private JWK: ML-DSA-65 (kty AKP, seed in priv) or Ed25519 (kty OKP, seed in d).
func SignerFromJWK(name string, jwk []byte) (NoteSigner, error) {
	if !isValidKeyName(name) {
		return NoteSigner{}, errorf(ErrInvalidKey, "invalid key name %q", name)
	}
	var fields map[string]any
	if err := json.Unmarshal(jwk, &fields); err != nil || fields == nil {
		return NoteSigner{}, errorf(ErrInvalidKey, "jwk must be a JSON object")
	}
	alg, err := algorithmForJWK(fields)
	if err != nil {
		return NoteSigner{}, err
	}
	publicKey, err := jwkBytes(fields, alg.publicField)
	if err != nil {
		return NoteSigner{}, err
	}
	seed, err := jwkBytes(fields, alg.seedField)
	if err != nil {
		return NoteSigner{}, err
	}
	derived, sign, err := alg.newSigner(seed)
	if err != nil {
		return NoteSigner{}, err
	}
	// a public key that does not match the seed would put the wrong key id on every signature
	if !bytes.Equal(derived, publicKey) {
		return NoteSigner{}, errorf(ErrInvalidKey, "jwk %s does not match its private key", alg.publicField)
	}
	return NoteSigner{Name: name, KeyID: keyID(name, alg.sigType, publicKey), Algorithm: alg.name, sign: sign}, nil
}

func VerifierFromVkey(vkey string) (NoteVerifier, error) {
	name, idHex, typed, err := parseVkey(vkey)
	if err != nil {
		return NoteVerifier{}, err
	}
	alg, err := algorithmForSigType(typed)
	if err != nil {
		return NoteVerifier{}, fmt.Errorf("%s: %w", name, err)
	}
	publicKey := typed[len(alg.sigType):]
	id := keyID(name, alg.sigType, publicKey)
	if hex.EncodeToString(id[:]) != idHex {
		return NoteVerifier{}, errorf(ErrInvalidKey, "key id %s does not match key", idHex)
	}
	verify, err := alg.newVerifier(publicKey)
	if err != nil {
		return NoteVerifier{}, err
	}
	return NoteVerifier{Name: name, KeyID: id, Algorithm: alg.name, verify: verify}, nil
}

func parseVkey(vkey string) (name, idHex string, typed []byte, err error) {
	// base64 may itself contain '+', so only the first two separate fields
	name, rest, _ := strings.Cut(vkey, "+")
	idHex, encoded, _ := strings.Cut(rest, "+")
	if !isValidKeyName(name) {
		return "", "", nil, errorf(ErrInvalidKey, "invalid key name %q", name)
	}
	typed, err = decodeBase64(encoded)
	return name, idHex, typed, err
}

func SignNote(text string, signers []NoteSigner) (string, error) {
	if err := checkNoteText(text); err != nil {
		return "", err
	}
	if len(signers) == 0 {
		return "", errorf(ErrInvalidNote, "at least one signer is required")
	}
	var note strings.Builder
	note.WriteString(text + "\n")
	for _, s := range signers {
		if !isValidKeyName(s.Name) || s.sign == nil {
			return "", errorf(ErrInvalidKey, "signer %q not built by SignerFromJWK", s.Name)
		}
		signature, err := s.sign([]byte(text))
		if err != nil {
			return "", fmt.Errorf("%w: sign with %s: %w", ErrInvalidKey, s.Name, err)
		}
		encoded := base64.StdEncoding.EncodeToString(slices.Concat(s.KeyID[:], signature))
		note.WriteString(signaturePrefix + s.Name + " " + encoded + "\n")
	}
	return note.String(), nil
}

// C2SP / x/mod semantics: unknown keys are skipped, a bad signature from a known key rejects the note
func VerifyNote(note string, verifiers []NoteVerifier) (VerifiedNote, error) {
	v, err := verifyKnownSignatures(note, verifiers)
	if err == nil && len(v.Verified) == 0 {
		return VerifiedNote{}, errorf(ErrInvalidSignature, "no signature from a known key")
	}
	return v, err
}

// like VerifyNote, but a note with no known signature verifies with none
func verifyKnownSignatures(note string, verifiers []NoteVerifier) (VerifiedNote, error) {
	split := strings.LastIndex(note, signatureSeparator)
	if split < 0 {
		return VerifiedNote{}, errorf(ErrInvalidNote, "no blank line before signatures")
	}
	text := note[:split+1]
	if err := checkNoteText(text); err != nil {
		return VerifiedNote{}, err
	}
	block, ok := strings.CutSuffix(note[split+len(signatureSeparator):], "\n")
	if !ok {
		return VerifiedNote{}, errorf(ErrInvalidNote, "signatures must end with a newline")
	}
	lines := strings.Split(block, "\n")
	if len(lines) > maxSignatures {
		return VerifiedNote{}, errorf(ErrInvalidNote, "too many signatures")
	}
	message := []byte(text)
	used := make([]bool, len(verifiers))
	var verified []NoteVerifier
	for _, line := range lines {
		sig, err := parseSignatureLine(line)
		if err != nil {
			return VerifiedNote{}, err
		}
		i := slices.IndexFunc(verifiers, func(v NoteVerifier) bool {
			return v.Name == sig.name && v.KeyID == sig.keyID
		})
		if i < 0 {
			continue
		}
		if used[i] {
			return VerifiedNote{}, errorf(ErrInvalidNote, "duplicate signature from %s", sig.name)
		}
		used[i] = true
		v := verifiers[i]
		if v.verify == nil {
			return VerifiedNote{}, errorf(ErrInvalidKey, "verifier %q not built by VerifierFromVkey or CosignerFromVkey", v.Name)
		}
		if !v.verify(message, sig.signature) {
			return VerifiedNote{}, errorf(ErrInvalidSignature, "bad signature from %s", sig.name)
		}
		verified = append(verified, v)
	}
	return VerifiedNote{Text: text, Verified: verified}, nil
}

func parseSignatureLine(line string) (signatureLine, error) {
	rest, ok := strings.CutPrefix(line, signaturePrefix)
	if !ok {
		return signatureLine{}, errorf(ErrInvalidNote, "signature line must start with an em dash and a space")
	}
	fields := strings.Split(rest, " ")
	if len(fields) != 2 || !isValidKeyName(fields[0]) {
		return signatureLine{}, errorf(ErrInvalidNote, "signature line must be '<name> <base64>'")
	}
	raw, err := decodeBase64(fields[1])
	if err != nil {
		return signatureLine{}, err
	}
	if len(raw) <= keyIDLength {
		return signatureLine{}, errorf(ErrInvalidNote, "signature too short")
	}
	return signatureLine{name: fields[0], keyID: [keyIDLength]byte(raw[:keyIDLength]), signature: raw[keyIDLength:]}, nil
}

func jwkBytes(fields map[string]any, field string) ([]byte, error) {
	text, ok := fields[field].(string)
	if !ok {
		return nil, errorf(ErrInvalidKey, "jwk has no %s", field)
	}
	return decodeBase64URL(text)
}

// signed-note text: non-empty, newline-terminated, valid UTF-8, no ASCII control characters but newline
func checkNoteText(text string) error {
	if !strings.HasSuffix(text, "\n") || !utf8.ValidString(text) || strings.ContainsFunc(text, isTextControl) {
		return errorf(ErrInvalidNote, "text must end in a newline and contain no control characters")
	}
	return nil
}

func isTextControl(r rune) bool {
	return r != '\n' && isControl(r)
}
