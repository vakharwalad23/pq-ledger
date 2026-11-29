package crypto

import "math/bits"

func MerkleRoot(leaves []Hash) Hash {
	if len(leaves) == 0 {
		return emptyRoot()
	}
	return subtreeHash(leaves)
}

// ponytail: rehashes O(size) leaves per proof, same as crypto-ts; cache subtree hashes if proofs get hot
func InclusionProof(leaves []Hash, index, size uint64) ([]Hash, error) {
	if err := checkTreeSize(size, leaves); err != nil {
		return nil, err
	}
	if index >= size {
		return nil, errorf(ErrInvalidRange, "index %d not in tree of size %d", index, size)
	}
	return inclusionPath(leaves[:size], int(index)), nil
}

func ConsistencyProof(leaves []Hash, oldSize, newSize uint64) ([]Hash, error) {
	if err := checkTreeSize(newSize, leaves); err != nil {
		return nil, err
	}
	if oldSize > newSize {
		return nil, errorf(ErrInvalidRange, "old size %d not in 0..%d", oldSize, newSize)
	}
	if oldSize == 0 || oldSize == newSize {
		return nil, nil
	}
	return subproof(leaves[:newSize], int(oldSize), true), nil
}

// RFC 9162 section 2.1.3.2
func VerifyInclusion(leaf Hash, index, size uint64, proof []Hash, root Hash) bool {
	if index >= size {
		return false
	}
	fn, sn, r := index, size-1, leaf
	for _, p := range proof {
		if sn == 0 {
			return false
		}
		if fn&1 == 1 || fn == sn {
			r = NodeHash(p, r)
			for fn&1 == 0 && fn != 0 {
				fn, sn = fn>>1, sn>>1
			}
		} else {
			r = NodeHash(r, p)
		}
		fn, sn = fn>>1, sn>>1
	}
	return sn == 0 && r == root
}

// RFC 9162 section 2.1.4.2, plus the trivial cases it excludes (old size 0 or equal sizes)
func VerifyConsistency(oldSize, newSize uint64, proof []Hash, oldRoot, newRoot Hash) bool {
	switch {
	case oldSize > newSize:
		return false
	case oldSize == newSize:
		return len(proof) == 0 && oldRoot == newRoot
	case oldSize == 0:
		return len(proof) == 0 && oldRoot == emptyRoot()
	case len(proof) == 0:
		return false
	}
	if oldSize&(oldSize-1) == 0 {
		proof = append([]Hash{oldRoot}, proof...)
	}
	fn, sn := oldSize-1, newSize-1
	for fn&1 == 1 {
		fn, sn = fn>>1, sn>>1
	}
	fr, sr := proof[0], proof[0]
	for _, c := range proof[1:] {
		if sn == 0 {
			return false
		}
		if fn&1 == 1 || fn == sn {
			fr, sr = NodeHash(c, fr), NodeHash(c, sr)
			for fn&1 == 0 && fn != 0 {
				fn, sn = fn>>1, sn>>1
			}
		} else {
			sr = NodeHash(sr, c)
		}
		fn, sn = fn>>1, sn>>1
	}
	return sn == 0 && fr == oldRoot && sr == newRoot
}

func subtreeHash(leaves []Hash) Hash {
	if len(leaves) == 1 {
		return leaves[0]
	}
	k := splitPoint(len(leaves))
	return NodeHash(subtreeHash(leaves[:k]), subtreeHash(leaves[k:]))
}

func inclusionPath(leaves []Hash, index int) []Hash {
	if len(leaves) == 1 {
		return nil
	}
	k := splitPoint(len(leaves))
	if index < k {
		return append(inclusionPath(leaves[:k], index), subtreeHash(leaves[k:]))
	}
	return append(inclusionPath(leaves[k:], index-k), subtreeHash(leaves[:k]))
}

// RFC 9162 SUBPROOF; m is the old tree size within this subtree
func subproof(leaves []Hash, m int, isWholeOldTree bool) []Hash {
	if m == len(leaves) {
		if isWholeOldTree {
			return nil
		}
		return []Hash{subtreeHash(leaves)}
	}
	k := splitPoint(len(leaves))
	if m <= k {
		return append(subproof(leaves[:k], m, isWholeOldTree), subtreeHash(leaves[k:]))
	}
	return append(subproof(leaves[k:], m-k, false), subtreeHash(leaves[:k]))
}

// largest power of two strictly below n (n >= 2), the RFC 9162 split point k
func splitPoint(n int) int {
	return 1 << (bits.Len(uint(n-1)) - 1)
}

func checkTreeSize(size uint64, leaves []Hash) error {
	if size > uint64(len(leaves)) {
		return errorf(ErrInvalidRange, "tree size %d not in 0..%d", size, len(leaves))
	}
	return nil
}
