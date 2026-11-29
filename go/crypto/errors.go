package crypto

import (
	"errors"
	"fmt"
)

// sentinel texts equal the crypto-ts CryptoError codes so both ports report failures alike
var (
	ErrInvalidJSON       = errors.New("invalid_json")
	ErrInvalidEncoding   = errors.New("invalid_encoding")
	ErrInvalidHash       = errors.New("invalid_hash")
	ErrInvalidRange      = errors.New("invalid_range")
	ErrInvalidCheckpoint = errors.New("invalid_checkpoint")
	ErrInvalidNote       = errors.New("invalid_note")
	ErrInvalidSignature  = errors.New("invalid_signature")
	ErrInvalidKey        = errors.New("invalid_key")
)

func errorf(kind error, format string, args ...any) error {
	return fmt.Errorf("%w: %s", kind, fmt.Sprintf(format, args...))
}
