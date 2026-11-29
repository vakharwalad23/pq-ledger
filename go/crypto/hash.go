package crypto

import "crypto/sha256"

const (
	hashSize   = sha256.Size
	leafPrefix = 0x00
	nodePrefix = 0x01
)

type Hash [hashSize]byte

func LeafHash(data []byte) Hash {
	return sha256.Sum256(append([]byte{leafPrefix}, data...))
}

func NodeHash(left, right Hash) Hash {
	var buf [1 + 2*hashSize]byte
	buf[0] = nodePrefix
	copy(buf[1:], left[:])
	copy(buf[1+hashSize:], right[:])
	return sha256.Sum256(buf[:])
}

func emptyRoot() Hash {
	return sha256.Sum256(nil)
}

func hashFromBytes(b []byte) (Hash, error) {
	if len(b) != hashSize {
		return Hash{}, errorf(ErrInvalidHash, "hash must be %d bytes, got %d", hashSize, len(b))
	}
	return Hash(b), nil
}
