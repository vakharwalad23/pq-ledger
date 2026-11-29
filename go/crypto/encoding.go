package crypto

import "encoding/base64"

// Go's decoder skips CR and LF even in Strict mode; the round trip rejects every non-canonical encoding
func decodeBase64(text string) ([]byte, error) {
	b, err := base64.StdEncoding.DecodeString(text)
	if err != nil || base64.StdEncoding.EncodeToString(b) != text {
		return nil, errorf(ErrInvalidEncoding, "non-canonical base64")
	}
	return b, nil
}

func decodeBase64URL(text string) ([]byte, error) {
	b, err := base64.RawURLEncoding.DecodeString(text)
	if err != nil || base64.RawURLEncoding.EncodeToString(b) != text {
		return nil, errorf(ErrInvalidEncoding, "non-canonical base64url")
	}
	return b, nil
}
