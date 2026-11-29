package main

import (
	"io"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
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
	if env := cloneEnv(""); !slices.Equal(env, []string{"GIT_TERMINAL_PROMPT=0"}) {
		t.Fatalf("env without token %v", env)
	}
	env := cloneEnv("secret")
	if !slices.Contains(env, "GIT_CONFIG_VALUE_0=Authorization: Bearer secret") || !slices.Contains(env, "GIT_CONFIG_KEY_0=http.extraHeader") {
		t.Fatalf("env %v", env)
	}
}
