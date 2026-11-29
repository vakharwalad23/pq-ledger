package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path"
	"strings"
)

type cloneInput struct {
	remote string
	// empty: last remote path segment without .git, as git names it
	dir   string
	token string
}

type cloned struct {
	dir    string
	remote string
	commit string
}

func cloneRepo(ctx context.Context, in cloneInput, progress io.Writer) (cloned, error) {
	u, err := url.Parse(in.remote)
	if err != nil {
		return cloned{}, fail(codeInvalidArgs, "remote: %w", err)
	}
	if in.token != "" && u.Scheme != "https" {
		return cloned{}, fail(codeInvalidArgs, "refusing to send the token to a non-https remote")
	}
	if strings.ContainsAny(in.token, "\r\n") {
		return cloned{}, fail(codeInvalidArgs, "token contains a line break")
	}
	dir := in.dir
	if dir == "" {
		dir = path.Base(strings.TrimSuffix(strings.TrimRight(u.Path, "/"), ".git"))
	}
	if dir == "" || dir == "." || dir == "/" {
		return cloned{}, fail(codeInvalidArgs, "cannot name a directory from the remote; pass one")
	}
	clone := exec.CommandContext(ctx, "git", "clone", "--quiet", "--", in.remote, dir)
	clone.Env = append(os.Environ(), cloneEnv(in.token)...)
	clone.Stdout, clone.Stderr = progress, progress
	if err := clone.Run(); err != nil {
		return cloned{}, fail(codeGitFailed, "git clone: %w", err)
	}
	var head bytes.Buffer
	revParse := exec.CommandContext(ctx, "git", "-C", dir, "rev-parse", "HEAD")
	revParse.Stdout, revParse.Stderr = &head, progress
	if err := revParse.Run(); err != nil {
		return cloned{}, fail(codeGitFailed, "git rev-parse HEAD: %w", err)
	}
	return cloned{dir: dir, remote: u.Redacted(), commit: strings.TrimSpace(head.String())}, nil
}

// env config keeps the token out of argv (ps) and out of the clone's .git/config
func cloneEnv(token string) []string {
	env := []string{"GIT_TERMINAL_PROMPT=0"}
	if token == "" {
		return env
	}
	return append(env,
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=http.extraHeader",
		fmt.Sprintf("GIT_CONFIG_VALUE_0=Authorization: Bearer %s", token),
	)
}
