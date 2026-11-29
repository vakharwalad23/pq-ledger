package crypto

import (
	"crypto/ed25519"
	"fmt"
	"strings"

	"github.com/cloudflare/circl/sign/mldsa/mldsa65"
)

type (
	verifyFunc func(message, signature []byte) bool
	signFunc   func(message []byte) ([]byte, error)
)

type signatureAlgorithm struct {
	name        string
	sigType     string
	jwkShape    map[string]string
	publicField string
	seedField   string
	newVerifier func(publicKey []byte) (verifyFunc, error)
	newSigner   func(seed []byte) (publicKey []byte, sign signFunc, err error)
}

// a function, not a package var, so the table cannot be mutated
func signatureAlgorithms() []signatureAlgorithm {
	return []signatureAlgorithm{
		{
			name:        "ML-DSA-65",
			sigType:     sigTypeMLDSA65,
			jwkShape:    map[string]string{"kty": "AKP", "alg": "ML-DSA-65"},
			publicField: "pub",
			seedField:   "priv",
			newVerifier: mldsa65Verifier,
			newSigner:   mldsa65Signer,
		},
		{
			name:        "Ed25519",
			sigType:     sigTypeEd25519,
			jwkShape:    map[string]string{"kty": "OKP", "crv": "Ed25519"},
			publicField: "x",
			seedField:   "d",
			newVerifier: ed25519Verifier,
			newSigner:   ed25519Signer,
		},
	}
}

func algorithmForJWK(fields map[string]any) (signatureAlgorithm, error) {
	for _, alg := range signatureAlgorithms() {
		if alg.matchesJWK(fields) {
			return alg, nil
		}
	}
	return signatureAlgorithm{}, errorf(ErrInvalidKey, "jwk is not an ML-DSA-65 or Ed25519 key")
}

func algorithmForSigType(typedKey []byte) (signatureAlgorithm, error) {
	for _, alg := range signatureAlgorithms() {
		if strings.HasPrefix(string(typedKey), alg.sigType) {
			return alg, nil
		}
	}
	return signatureAlgorithm{}, errorf(ErrInvalidKey, "unknown signature type")
}

func (a signatureAlgorithm) matchesJWK(fields map[string]any) bool {
	for k, v := range a.jwkShape {
		if fields[k] != v {
			return false
		}
	}
	return true
}

// ponytail: circl until the stdlib exposes crypto/mldsa (Go 1.26 has only crypto/internal/fips140/mldsa)
func mldsa65Verifier(publicKey []byte) (verifyFunc, error) {
	var pk mldsa65.PublicKey
	if err := pk.UnmarshalBinary(publicKey); err != nil {
		return nil, fmt.Errorf("%w: ML-DSA-65 public key: %w", ErrInvalidKey, err)
	}
	return func(message, signature []byte) bool {
		return mldsa65.Verify(&pk, message, nil, signature)
	}, nil
}

func mldsa65Signer(seed []byte) ([]byte, signFunc, error) {
	if len(seed) != mldsa65.SeedSize {
		return nil, nil, errorf(ErrInvalidKey, "ML-DSA-65 seed must be %d bytes", mldsa65.SeedSize)
	}
	pk, sk := mldsa65.NewKeyFromSeed((*[mldsa65.SeedSize]byte)(seed))
	sign := func(message []byte) ([]byte, error) {
		signature := make([]byte, mldsa65.SignatureSize)
		// hedged (randomized) signing, as Web Crypto does
		if err := mldsa65.SignTo(sk, message, nil, true, signature); err != nil {
			return nil, err
		}
		return signature, nil
	}
	return pk.Bytes(), sign, nil
}

func ed25519Verifier(publicKey []byte) (verifyFunc, error) {
	if len(publicKey) != ed25519.PublicKeySize {
		return nil, errorf(ErrInvalidKey, "Ed25519 public key must be %d bytes", ed25519.PublicKeySize)
	}
	return func(message, signature []byte) bool {
		return ed25519.Verify(publicKey, message, signature)
	}, nil
}

func ed25519Signer(seed []byte) ([]byte, signFunc, error) {
	if len(seed) != ed25519.SeedSize {
		return nil, nil, errorf(ErrInvalidKey, "Ed25519 seed must be %d bytes", ed25519.SeedSize)
	}
	sk := ed25519.NewKeyFromSeed(seed)
	publicKey, ok := sk.Public().(ed25519.PublicKey)
	if !ok {
		return nil, nil, errorf(ErrInvalidKey, "Ed25519 key has no public half")
	}
	return publicKey, func(message []byte) ([]byte, error) {
		return ed25519.Sign(sk, message), nil
	}, nil
}
