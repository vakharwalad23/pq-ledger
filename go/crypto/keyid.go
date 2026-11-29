package crypto

import (
	"crypto/sha256"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	keyIDLength    = 4
	nameSeparator  = 0x0a
	sigTypeEd25519 = "\x01"
	// C2SP signed-note assigns no ML-DSA-65 byte; 0xff + long identifier is its rule for unassigned types
	sigTypeMLDSA65 = "\xffML-DSA-65"
	nextLine       = 0x85
	byteOrderMark  = 0xfeff
)

func keyID(name, sigType string, publicKey []byte) [keyIDLength]byte {
	sum := sha256.Sum256(slices.Concat([]byte(name), []byte{nameSeparator}, []byte(sigType), publicKey))
	return [keyIDLength]byte(sum[:keyIDLength])
}

func isValidKeyName(name string) bool {
	return name != "" && utf8.ValidString(name) && !strings.ContainsFunc(name, isNameBreak)
}

// crypto-ts matches JS \s, which is unicode.IsSpace minus U+0085 plus U+FEFF
func isNameBreak(r rune) bool {
	return r == '+' || r == byteOrderMark || (unicode.IsSpace(r) && r != nextLine)
}
