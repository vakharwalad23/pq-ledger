package crypto

import (
	"errors"
	"slices"
	"testing"
)

type merkleVectors struct {
	Leaves    []string
	Roots     []string
	Inclusion []struct {
		Index, Size uint64
		Proof       []string
	}
	Consistency []struct {
		Old, New uint64
		Proof    []string
	}
}

func loadMerkle(t *testing.T) (leaves, roots []Hash, v merkleVectors) {
	t.Helper()
	loadVector(t, "merkle", &v)
	for _, l := range v.Leaves {
		leaves = append(leaves, LeafHash(fromHex(t, l)))
	}
	for _, r := range v.Roots {
		roots = append(roots, hashFromHex(t, r))
	}
	return leaves, roots, v
}

func hashesFromHex(t *testing.T, texts []string) []Hash {
	t.Helper()
	out := make([]Hash, 0, len(texts))
	for _, s := range texts {
		out = append(out, hashFromHex(t, s))
	}
	return out
}

func tampered(h Hash) Hash {
	h[0] ^= 1
	return h
}

const (
	propertySize = 64
	frontierSize = 300
)

func generatedLeaves(n int) []Hash {
	leaves := make([]Hash, n)
	for i := range leaves {
		leaves[i] = LeafHash([]byte{byte(i % 256), byte(i / 256)})
	}
	return leaves
}

func TestRootsMatchVectorsForEveryPrefixSize(t *testing.T) {
	leaves, roots, _ := loadMerkle(t)
	for n, want := range roots {
		if got := MerkleRoot(leaves[:n]); got != want {
			t.Errorf("root of %d leaves = %x, want %x", n, got, want)
		}
	}
}

func TestInclusionProofsMatchVectorsAndVerify(t *testing.T) {
	leaves, roots, v := loadMerkle(t)
	for _, c := range v.Inclusion {
		want := hashesFromHex(t, c.Proof)
		got, err := InclusionProof(leaves, c.Index, c.Size)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("inclusion %d/%d = %x, %v", c.Index, c.Size, got, err)
		}
		if !VerifyInclusion(leaves[c.Index], c.Index, c.Size, want, roots[c.Size]) {
			t.Errorf("inclusion %d/%d does not verify", c.Index, c.Size)
		}
	}
}

func TestConsistencyProofsMatchVectorsAndVerify(t *testing.T) {
	leaves, roots, v := loadMerkle(t)
	for _, c := range v.Consistency {
		want := hashesFromHex(t, c.Proof)
		got, err := ConsistencyProof(leaves, c.Old, c.New)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("consistency %d->%d = %x, %v", c.Old, c.New, got, err)
		}
		if !VerifyConsistency(c.Old, c.New, want, roots[c.Old], roots[c.New]) {
			t.Errorf("consistency %d->%d does not verify", c.Old, c.New)
		}
	}
}

func TestEveryInclusionProofVerifiesAndTamperingFails(t *testing.T) {
	leaves := generatedLeaves(propertySize)
	for size := uint64(1); size <= propertySize; size++ {
		root := MerkleRoot(leaves[:size])
		for i := range size {
			proof, err := InclusionProof(leaves, i, size)
			if err != nil {
				t.Fatal(err)
			}
			leaf := leaves[i]
			if !VerifyInclusion(leaf, i, size, proof, root) {
				t.Errorf("inclusion %d/%d does not verify", i, size)
			}
			bad := VerifyInclusion(tampered(leaf), i, size, proof, root) ||
				VerifyInclusion(leaf, i, size, proof, tampered(root)) ||
				VerifyInclusion(leaf, i, size, append(slices.Clone(proof), root), root)
			if size > 1 {
				flipped := slices.Clone(proof)
				flipped[0] = tampered(flipped[0])
				bad = bad ||
					VerifyInclusion(leaf, (i+1)%size, size, proof, root) ||
					VerifyInclusion(leaf, i, size, proof[1:], root) ||
					VerifyInclusion(leaf, i, size, flipped, root)
			}
			if bad {
				t.Errorf("tampered inclusion %d/%d verifies", i, size)
			}
		}
	}
}

func TestEveryConsistencyProofVerifiesAndTamperingFails(t *testing.T) {
	leaves := generatedLeaves(propertySize)
	roots := make([]Hash, propertySize+1)
	for n := range roots {
		roots[n] = MerkleRoot(leaves[:n])
	}
	for newSize := uint64(0); newSize <= propertySize; newSize++ {
		for oldSize := uint64(0); oldSize <= newSize; oldSize++ {
			proof, err := ConsistencyProof(leaves, oldSize, newSize)
			if err != nil {
				t.Fatal(err)
			}
			oldRoot, newRoot := roots[oldSize], roots[newSize]
			if !VerifyConsistency(oldSize, newSize, proof, oldRoot, newRoot) {
				t.Errorf("consistency %d->%d does not verify", oldSize, newSize)
			}
			// every tree extends the empty tree, so the new root is unconstrained
			if oldSize == 0 {
				continue
			}
			bad := VerifyConsistency(oldSize, newSize, proof, oldRoot, tampered(newRoot))
			if oldSize < newSize {
				flipped := slices.Clone(proof)
				flipped[0] = tampered(flipped[0])
				bad = bad ||
					VerifyConsistency(oldSize, newSize, append(slices.Clone(proof), newRoot), oldRoot, newRoot) ||
					VerifyConsistency(oldSize, newSize, proof, tampered(oldRoot), newRoot) ||
					VerifyConsistency(oldSize, newSize, proof[1:], oldRoot, newRoot) ||
					VerifyConsistency(oldSize, newSize, flipped, oldRoot, newRoot)
			}
			if bad {
				t.Errorf("tampered consistency %d->%d verifies", oldSize, newSize)
			}
		}
	}
}

func TestVerifiersRejectOutOfRangeSizes(t *testing.T) {
	leaves, roots, _ := loadMerkle(t)
	if VerifyInclusion(leaves[0], 1, 1, nil, roots[1]) {
		t.Error("inclusion with index == size verifies")
	}
	if VerifyConsistency(2, 1, nil, roots[2], roots[1]) {
		t.Error("consistency with old > new verifies")
	}
	if VerifyConsistency(0, 3, []Hash{roots[3]}, roots[0], roots[3]) {
		t.Error("consistency from empty tree with non-empty proof verifies")
	}
	if VerifyConsistency(2, 3, nil, roots[2], roots[3]) {
		t.Error("consistency with empty proof verifies")
	}
}

func TestProofBuildersRejectOutOfRangeInput(t *testing.T) {
	leaves, _, _ := loadMerkle(t)
	n := uint64(len(leaves))
	cases := []func() ([]Hash, error){
		func() ([]Hash, error) { return InclusionProof(leaves, 0, n+1) },
		func() ([]Hash, error) { return InclusionProof(leaves, 3, 3) },
		func() ([]Hash, error) { return InclusionProof(leaves, 0, 0) },
		func() ([]Hash, error) { return ConsistencyProof(leaves, 0, n+1) },
		func() ([]Hash, error) { return ConsistencyProof(leaves, 4, 3) },
	}
	for i, build := range cases {
		if _, err := build(); !errors.Is(err, ErrInvalidRange) {
			t.Errorf("case %d: err = %v, want ErrInvalidRange", i, err)
		}
	}
}

func TestFrontierRootEqualsMerkleRootAtEverySize(t *testing.T) {
	leaves := generatedLeaves(frontierSize)
	f := Frontier{}
	for n := 0; ; n++ {
		root, err := FrontierRoot(f)
		if err != nil || root != MerkleRoot(leaves[:n]) {
			t.Fatalf("frontier root at size %d = %x, %v", n, root, err)
		}
		if n == len(leaves) {
			return
		}
		if f, err = AppendLeaf(f, leaves[n]); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAppendLeafDoesNotMutateInput(t *testing.T) {
	leaves, _, _ := loadMerkle(t)
	f := Frontier{Size: 3, Nodes: []Hash{subtreeHash(leaves[:2]), leaves[2]}}
	before := slices.Clone(f.Nodes)
	if _, err := AppendLeaf(f, leaves[3]); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(f.Nodes, before) {
		t.Error("AppendLeaf mutated the input frontier")
	}
}

func TestFrontierRejectsNodeCountThatDoesNotMatchSize(t *testing.T) {
	leaves, _, _ := loadMerkle(t)
	bad := []Frontier{
		{Size: 0, Nodes: leaves[:1]},
		{Size: 1},
		{Size: 3, Nodes: leaves[:1]},
		{Size: 4, Nodes: leaves[:2]},
	}
	for _, f := range bad {
		if _, err := FrontierRoot(f); !errors.Is(err, ErrInvalidRange) {
			t.Errorf("FrontierRoot(size %d, %d nodes) err = %v", f.Size, len(f.Nodes), err)
		}
		if _, err := AppendLeaf(f, leaves[0]); !errors.Is(err, ErrInvalidRange) {
			t.Errorf("AppendLeaf(size %d, %d nodes) err = %v", f.Size, len(f.Nodes), err)
		}
	}
}
