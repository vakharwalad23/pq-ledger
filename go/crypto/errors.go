package crypto

import (
	"errors"
	"fmt"
)

// sentinel texts equal the crypto-ts CryptoError codes so both ports report failures alike
var (
	ErrInvalidJSON  = errors.New("invalid_json")
	ErrInvalidRange = errors.New("invalid_range")
)

func errorf(kind error, format string, args ...any) error {
	return fmt.Errorf("%w: %s", kind, fmt.Sprintf(format, args...))
}
