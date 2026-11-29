//go:build integration

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/exec"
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
	// 10 seals of 10: the re-signed range starts at the seal holding the forged entry
	demoSeals     = 10
	demoSealSize  = 10
	demoTamperSeq = 42
	demoIDLen     = 8
	workerDir     = "../../../apps/ledger-worker"
	artifactsNS   = "ledger"
	// wrangler has no revoke for repo tokens; a short TTL bounds the attacker token
	writeTokenTTL = "300"
)

type liveLedger struct {
	client     *sdk.Client
	apiURL     string
	adminToken string
	entity     string
	repo       string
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

func openLedger(t *testing.T, entity string) liveLedger {
	t.Helper()
	l := liveLedger{
		apiURL:     strings.TrimRight(requireEnv(t, "LEDGER_API_URL"), "/"),
		adminToken: requireEnv(t, "LEDGER_ADMIN_TOKEN"),
		entity:     entity,
	}
	secret := requireEnv(t, "LEDGER_API_HMAC_SECRET")
	witness := requireEnv(t, "LEDGER_IT_WITNESS")
	client, err := sdk.New(sdk.Config{BaseURL: l.apiURL, HMACSecret: secret})
	if err != nil {
		t.Fatal(err)
	}
	l.client = client
	res, err := client.Init(t.Context(), l.entity, witness)
	if err != nil {
		t.Fatalf("init %s: %v", l.entity, err)
	}
	l.repo = res.Repo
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

func noteCheckpoint(t *testing.T, note string) crypto.Checkpoint {
	t.Helper()
	text, _, _ := strings.Cut(note, "\n\n")
	c, err := crypto.ParseCheckpoint(text + "\n")
	if err != nil {
		t.Fatalf("parse checkpoint: %v", err)
	}
	return c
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
		if noteCheckpoint(t, note).Size >= size {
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

// the auditor's trust anchor: the operator's published keys, not the repo's own keys.json
func (l liveLedger) trustedKeysFile(t *testing.T) string {
	t.Helper()
	keys, err := l.call(t.Context(), http.MethodGet, "/.well-known/ledger-keys.json", "", "")
	if err != nil {
		t.Fatal(err)
	}
	return writeFile(t, string(keys))
}

func cliWant(t *testing.T, want int, args ...string) string {
	t.Helper()
	code, stdout, stderr := runCLI(t, args...)
	if code != want {
		t.Fatalf("%s: exit %d, want %d\n%s%s", args[0], code, want, stdout, stderr)
	}
	return stdout
}

func gitRun(t *testing.T, dir string, env []string, args ...string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), env...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

// any holder of Cloudflare account access can mint a repo write token outside the Worker
func issueWriteToken(t *testing.T, repo string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "pnpm", "exec", "wrangler", "artifacts", "repos", "issue-token", repo,
		"--namespace", artifactsNS, "--scope", "write", "--ttl", writeTokenTTL, "--json")
	cmd.Dir = workerDir
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("wrangler issue-token: %v\n%s", err, stderr.String())
	}
	var tok struct {
		Plaintext string `json:"plaintext"`
	}
	// never echo out: it holds the token
	if err := json.Unmarshal(out, &tok); err != nil || tok.Plaintext == "" {
		t.Fatalf("wrangler issue-token: no token in output: %v", err)
	}
	return tok.Plaintext
}

func readFiles(t *testing.T, dir string) map[string]string {
	t.Helper()
	files := map[string]string{}
	fsys := os.DirFS(dir)
	err := fs.WalkDir(fsys, ".", func(path string, d fs.DirEntry, err error) error {
		switch {
		case err != nil:
			return err
		case d.IsDir() && d.Name() == ".git":
			return fs.SkipDir
		case d.IsDir():
			return nil
		}
		data, err := fs.ReadFile(fsys, path)
		files[path] = string(data)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// TestRealRepo drives a deployed Worker: append, wait for the seal push to land in Artifacts, clone and verify it.
func TestRealRepo(t *testing.T) {
	l := openLedger(t, requireEnv(t, "LEDGER_IT_ENTITY"))
	last := l.appendBatch(t, testEvents(rand.Text(), 0, realRepoEvents))
	note := l.waitSealed(t, last.Seq+1)
	tok := l.issueAuditToken(t)
	proof, err := l.client.GetInclusionProof(t.Context(), l.entity, last.Seq, noteCheckpoint(t, note).Size)
	if err != nil {
		t.Fatal(err)
	}

	dir := filepath.Join(t.TempDir(), "repo")
	held := writeFile(t, note)
	keysFile := l.trustedKeysFile(t)
	proofFile := writeFile(t, string(proofJSON(t, proof)))
	steps := [][]string{
		{"clone", tok.Remote, dir, "--token", tok.Token},
		{"check", dir, "--keys", keysFile},
		{"compare", dir, "--checkpoint", held, "--keys", keysFile},
		{"inclusion", "--seq", strconv.FormatUint(last.Seq, 10), "--proof", proofFile, "--checkpoint", held, "--keys", keysFile, "--leaf-hash", last.LeafHash},
	}
	for _, args := range steps {
		cliWant(t, exitIntact, args...)
	}
}

// TestLoad reports append throughput and seal latency per batch size against a deployed Worker.
func TestLoad(t *testing.T) {
	l := openLedger(t, requireEnv(t, "LEDGER_LOAD_ENTITY"))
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

// TestTamperDemo plays an attacker with Cloudflare account access on a fresh entity: forge one entry, re-sign, force-push; the witness email must expose it.
func TestTamperDemo(t *testing.T) {
	l := openLedger(t, "tamper-demo-"+strings.ToLower(rand.Text()[:demoIDLen]))
	runID := rand.Text()
	var note string
	for i := range demoSeals {
		last := l.appendBatch(t, testEvents(runID, i*demoSealSize, demoSealSize))
		note = l.waitSealed(t, last.Seq+1)
	}
	emailed, err := l.client.ResendWitness(t.Context(), l.entity)
	if err != nil {
		t.Fatal(err)
	}
	held := noteCheckpoint(t, note)
	if emailed != held.Size {
		t.Fatalf("witness email has size %d, held note %d", emailed, held.Size)
	}
	t.Logf("1. entity %s: %d events in %d seals; witness email sent for size %d root %s",
		l.entity, held.Size, demoSeals, held.Size, encodeHash(held.Root))

	heldFile := writeFile(t, note)
	keysFile := l.trustedKeysFile(t)
	tok := l.issueAuditToken(t)
	dir := filepath.Join(t.TempDir(), "repo")
	cliWant(t, exitIntact, "clone", tok.Remote, dir, "--token", tok.Token)
	t.Logf("2. auditor clone matches the emailed checkpoint:\n%s",
		cliWant(t, exitIntact, "compare", dir, "--checkpoint", heldFile, "--keys", keysFile))

	forged := newAttacker(t).forge(t, readFiles(t, dir), demoTamperSeq)
	writeFiles(t, dir, forged)
	t.Logf("3. attacker edits seq %d, recomputes the roots and re-signs every later checkpoint with its own key:\n%s\n%s",
		demoTamperSeq, gitRun(t, dir, nil, "diff", "--stat"), gitRun(t, dir, nil, "diff", "-U0", "--", entriesDir))

	from := demoTamperSeq / demoSealSize * demoSealSize
	sealed := gitRun(t, dir, nil, "log", "--format=%H", fmt.Sprintf("--grep=^seal %d-", from))
	author := strings.Split(gitRun(t, dir, nil, "log", "-1", "--format=%an%n%ae", sealed), "\n")
	cp := noteCheckpoint(t, forged[latest])
	gitRun(t, dir, nil, "reset", "--soft", sealed+"~1")
	gitRun(t, dir, nil, "add", "-A")
	gitRun(t, dir, nil, "-c", "user.name="+author[0], "-c", "user.email="+author[1], "commit", "--quiet",
		"-m", fmt.Sprintf("seal %d-%d size=%d root=%s", from, cp.Size-1, cp.Size, encodeHash(cp.Root)))
	t.Logf("4. attacker rewrites history from seal %d- and force-pushes with a wrangler-minted write token:\n%s",
		from, gitRun(t, dir, cloneEnv(issueWriteToken(t, l.repo)), "push", "--force", "origin", "HEAD:main"))

	fresh := filepath.Join(t.TempDir(), "repo")
	cliWant(t, exitIntact, "clone", tok.Remote, fresh, "--token", tok.Token)
	t.Logf("5. the repo alone checks intact: it trusts the attacker key it carries\n%s", cliWant(t, exitIntact, "check", fresh))
	pinned := cliWant(t, exitTampered, "check", fresh, "--keys", keysFile)
	t.Logf("6. the operator's published keys reject the re-signed checkpoints:\n%s", pinned)
	compared := cliWant(t, exitTampered, "compare", fresh, "--checkpoint", heldFile, "--keys", keysFile)
	t.Logf("7. the emailed checkpoint exposes the rewrite:\n%s", compared)
	want := fmt.Sprintf("first bad seq %d", from)
	if !strings.Contains(pinned, want) || !strings.Contains(compared, want) || !strings.Contains(compared, codeHeldMismatch) {
		t.Fatalf("want %q in both reports and %s in compare", want, codeHeldMismatch)
	}
}
