package crypto

import (
	"math/bits"
	"slices"
)

// Frontier is the compact range [0, Size): one perfect-subtree root per set bit of Size, largest first.
type Frontier struct {
	Size  uint64
	Nodes []Hash
}

func AppendLeaf(f Frontier, leaf Hash) (Frontier, error) {
	if err := checkFrontier(f); err != nil {
		return Frontier{}, err
	}
	nodes := slices.Clone(f.Nodes)
	carry := leaf
	for s := f.Size; s&1 == 1; s >>= 1 {
		last := len(nodes) - 1
		carry = NodeHash(nodes[last], carry)
		nodes = nodes[:last]
	}
	return Frontier{Size: f.Size + 1, Nodes: append(nodes, carry)}, nil
}

func FrontierRoot(f Frontier) (Hash, error) {
	if err := checkFrontier(f); err != nil {
		return Hash{}, err
	}
	if len(f.Nodes) == 0 {
		return emptyRoot(), nil
	}
	root := f.Nodes[len(f.Nodes)-1]
	for i := len(f.Nodes) - 2; i >= 0; i-- {
		root = NodeHash(f.Nodes[i], root)
	}
	return root, nil
}

// a frontier restored from storage must match its size, or every later root is silently wrong
func checkFrontier(f Frontier) error {
	if len(f.Nodes) != bits.OnesCount64(f.Size) {
		return errorf(ErrInvalidRange, "frontier has %d nodes for size %d", len(f.Nodes), f.Size)
	}
	return nil
}
