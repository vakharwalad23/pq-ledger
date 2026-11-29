//go:build integration

package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
	"github.com/vakharwalad23/pq-ledger/go/sdk"
)

const (
	realRepoEvents = 3
	auditTokenTTL  = 600
	loadRounds     = 10
	sealPoll       = 250 * time.Millisecond
	sealTimeout    = 2 * time.Minute
	testEventType  = "integration_test"
)

type liveLedger struct {
	client     *sdk.Client
	apiURL     string
	adminToken string
	entity     string
}

type auditToken struct {
	Remote  string `json:"remote"`
	Token   string `json:"token"`
	TokenID string `json:"token_id"`
}

func requireEnv(t *testing.T, name string) string {
	t.Helper()
	v := os.Getenv(name)
	if v == "" {
		t.Skipf("%s not set", name)
	}
	return v
}

func openLedger(t *testing.T, entityEnv string) liveLedger {
	t.Helper()
	l := liveLedger{
		apiURL:     strings.TrimRight(requireEnv(t, "LEDGER_API_URL"), "/"),
		adminToken: requireEnv(t, "LEDGER_ADMIN_TOKEN"),
		entity:     requireEnv(t, entityEnv),
	}
	secret := requireEnv(t, "LEDGER_API_HMAC_SECRET")
	witness := requireEnv(t, "LEDGER_IT_WITNESS")
	client, err := sdk.New(sdk.Config{BaseURL: l.apiURL, HMACSecret: secret})
	if err != nil {
		t.Fatal(err)
	}
	l.client = client
	if _, err := client.Init(t.Context(), l.entity, witness); err != nil {
		t.Fatalf("init %s: %v", l.entity, err)
	}
	return l
}

func testEvents(runID string, from, n int) []sdk.Event {
	events := make([]sdk.Event, n)
	for i := range events {
		events[i] = sdk.Event{
			EventID: fmt.Sprintf("%s-%d", runID, from+i),
			Type:    testEventType,
			TS:      time.Now().UnixMilli(),
			Data:    map[string]int{"n": from + i},
		}
	}
	return events
}

func noteSize(t *testing.T, note string) uint64 {
	t.Helper()
	text, _, _ := strings.Cut(note, "\n\n")
	c, err := crypto.ParseCheckpoint(text + "\n")
	if err != nil {
		t.Fatalf("parse checkpoint: %v", err)
	}
	return c.Size
}

func (l liveLedger) appendBatch(t *testing.T, events []sdk.Event) crypto.Receipt {
	t.Helper()
	receipts, err := l.client.AppendBatch(t.Context(), l.entity, events)
	if err != nil {
		t.Fatalf("append batch: %v", err)
	}
	return receipts[len(receipts)-1]
}

func (l liveLedger) waitSealed(t *testing.T, size uint64) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), sealTimeout)
	defer cancel()
	ticker := time.NewTicker(sealPoll)
	defer ticker.Stop()
	for {
		note, err := l.client.GetCheckpoint(ctx, l.entity)
		if err != nil {
			t.Fatalf("wait for size %d: %v", size, err)
		}
		if noteSize(t, note) >= size {
			return note
		}
		select {
		case <-ctx.Done():
			t.Fatalf("wait for size %d: %v", size, ctx.Err())
		case <-ticker.C:
		}
	}
}

// bearer "" sends no Authorization header (public routes)
func (l liveLedger) call(ctx context.Context, method, path, body, bearer string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, l.apiURL+path, strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("%s %s: status %d: %s", method, path, resp.StatusCode, data)
	}
	return data, nil
}

func (l liveLedger) issueAuditToken(t *testing.T) auditToken {
	t.Helper()
	entityPath := "/v1/entities/" + url.PathEscape(l.entity)
	data, err := l.call(t.Context(), http.MethodPost, entityPath+"/audit-token", fmt.Sprintf(`{"ttl":%d}`, auditTokenTTL), l.adminToken)
	if err != nil {
		t.Fatal(err)
	}
	var tok auditToken
	if err := json.Unmarshal(data, &tok); err != nil || tok.Token == "" || tok.TokenID == "" {
		t.Fatalf("audit token response: %v", err)
	}
	t.Cleanup(func() {
		// t.Context is already canceled when cleanups run
		path := entityPath + "/audit-tokens/" + url.PathEscape(tok.TokenID)
		if _, err := l.call(context.Background(), http.MethodDelete, path, "", l.adminToken); err != nil {
			t.Errorf("revoke audit token: %v", err)
		}
	})
	return tok
}

// TestRealRepo drives a deployed Worker: append, wait for the seal push to land in Artifacts, clone and verify it.
func TestRealRepo(t *testing.T) {
	l := openLedger(t, "LEDGER_IT_ENTITY")
	last := l.appendBatch(t, testEvents(rand.Text(), 0, realRepoEvents))
	note := l.waitSealed(t, last.Seq+1)
	tok := l.issueAuditToken(t)
	proof, err := l.client.GetInclusionProof(t.Context(), l.entity, last.Seq, noteSize(t, note))
	if err != nil {
		t.Fatal(err)
	}
	keys, err := l.call(t.Context(), http.MethodGet, "/.well-known/ledger-keys.json", "", "")
	if err != nil {
		t.Fatal(err)
	}

	dir := filepath.Join(t.TempDir(), "repo")
	held := writeFile(t, note)
	keysFile := writeFile(t, string(keys))
	proofFile := writeFile(t, string(proofJSON(t, proof)))
	steps := [][]string{
		{"clone", tok.Remote, dir, "--token", tok.Token},
		{"check", dir, "--keys", keysFile},
		{"compare", dir, "--checkpoint", held, "--keys", keysFile},
		{"inclusion", "--seq", strconv.FormatUint(last.Seq, 10), "--proof", proofFile, "--checkpoint", held, "--keys", keysFile, "--leaf-hash", last.LeafHash},
	}
	for _, args := range steps {
		if code, stdout, stderr := runCLI(t, args...); code != exitIntact {
			t.Fatalf("%s: exit %d\n%s%s", args[0], code, stdout, stderr)
		}
	}
}

// TestLoad reports append throughput and seal latency per batch size against a deployed Worker.
func TestLoad(t *testing.T) {
	l := openLedger(t, "LEDGER_LOAD_ENTITY")
	runID := rand.Text()
	next := 0
	// 500 = MAX_BATCH: a full batch seals at once, smaller ones wait SEAL_INTERVAL_MS
	for _, n := range []int{1, 100, 500} {
		start := time.Now()
		last := l.appendBatch(t, testEvents(runID, next, n))
		next += n
		l.waitSealed(t, last.Seq+1)
		seal := time.Since(start)

		latencies := make([]time.Duration, loadRounds)
		start = time.Now()
		for i := range latencies {
			sent := time.Now()
			last = l.appendBatch(t, testEvents(runID, next, n))
			latencies[i] = time.Since(sent)
			next += n
		}
		rate := float64(loadRounds*n) / time.Since(start).Seconds()
		slices.Sort(latencies)
		t.Logf("batch %3d: %6.0f events/s, p50 request %v, append-to-checkpoint %v",
			n, rate, latencies[loadRounds/2].Round(time.Millisecond), seal.Round(time.Millisecond))
		// drain the backlog so the next batch size times its seal from an empty pending set
		l.waitSealed(t, last.Seq+1)
	}
}
