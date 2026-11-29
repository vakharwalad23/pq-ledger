package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func git(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// a bare repo named like an Artifacts remote, with one commit
func sourceRepo(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	work, bare := filepath.Join(root, "work"), filepath.Join(root, "entity-acct_42.git")
	git(t, "init", "--quiet", "--initial-branch=main", work)
	git(t, "-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "init")
	git(t, "clone", "--quiet", "--bare", work, bare)
	return bare, git(t, "-C", work, "rev-parse", "HEAD")
}

func TestCloneLocal(t *testing.T) {
	bare, head := sourceRepo(t)
	t.Chdir(t.TempDir())
	out, err := cloneRepo(t.Context(), cloneInput{remote: bare}, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if out.dir != "entity-acct_42" || out.commit != head {
		t.Fatalf("cloned %+v, want dir entity-acct_42 at %s", out, head)
	}
	named, err := cloneRepo(t.Context(), cloneInput{remote: bare, dir: "audit"}, io.Discard)
	if err != nil || named.dir != "audit" || named.commit != head {
		t.Fatalf("cloned %+v err %v", named, err)
	}
}

func TestCloneRefusesUnsafeToken(t *testing.T) {
	for name, in := range map[string]cloneInput{
		"plain http":      {remote: "http://example.com/git/ledger/entity-a.git", token: "t"},
		"local path":      {remote: "/tmp/entity-a.git", token: "t"},
		"header break":    {remote: "https://example.com/git/ledger/entity-a.git", token: "t\r\nX-Evil: 1"},
		"no dir from url": {remote: "https://example.com/"},
	} {
		if _, err := cloneRepo(t.Context(), in, io.Discard); errorCode(err) != codeInvalidArgs {
			t.Fatalf("%s: err %v", name, err)
		}
	}
}

func TestCloneEnv(t *testing.T) {
	env := cloneEnv("secret")
	for _, want := range []string{"GIT_ASKPASS=", "GIT_CONFIG_VALUE_1=Authorization: Bearer secret", "GIT_CONFIG_COUNT=2"} {
		if !slices.Contains(env, want) {
			t.Fatalf("env %v lacks %q", env, want)
		}
	}
	if slices.ContainsFunc(cloneEnv(""), func(e string) bool { return strings.Contains(e, "Bearer") }) {
		t.Fatalf("env without token sends a header: %v", cloneEnv(""))
	}
}

// IDE terminals export GIT_ASKPASS; a rejected clone must fail instead of waiting on a prompt nobody sees
func TestCloneRejectedFailsWithoutPrompt(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("WWW-Authenticate", `Basic realm="git"`)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(server.Close)
	askpass := filepath.Join(t.TempDir(), "askpass")
	if err := os.WriteFile(askpass, []byte("#!/bin/sh\nsleep 30\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_ASKPASS", askpass)
	t.Chdir(t.TempDir())
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	start := time.Now()
	_, err := cloneRepo(ctx, cloneInput{remote: server.URL + "/git/ledger/entity-a.git"}, io.Discard)
	if errorCode(err) != codeGitFailed || time.Since(start) > 10*time.Second {
		t.Fatalf("err %v after %s", err, time.Since(start))
	}
}
