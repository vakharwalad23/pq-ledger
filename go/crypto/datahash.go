package crypto

import (
	"crypto/sha256"
	"encoding/base64"
)

// DataHash is what hash_only clients send in place of data; jsonText is the data as JSON text.
func DataHash(jsonText []byte) (string, error) {
	canonical, err := CanonicalJSON(jsonText)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(canonical)
	return base64.StdEncoding.EncodeToString(sum[:]), nil
}
