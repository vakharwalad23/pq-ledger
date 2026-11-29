package main

import (
	"bytes"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeTree(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	writeFiles(t, dir, files)
	return dir
}

func writeFiles(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for path, content := range files {
		full := filepath.Join(dir, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func writeFile(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func runCLI(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := run(t.Context(), args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func TestRunExitCodes(t *testing.T) {
	v := loadVector(t)
	dir := writeTree(t, v.Files)
	tampered := maps.Clone(v.Files)
	tampered[firstSeal] = strings.Replace(tampered[firstSeal], `"to":"pro"`, `"to":"max"`, 1)
	tamperedDir := writeTree(t, tampered)
	held := writeFile(t, v.Files[checkpoint5])
	export := writeFile(t, v.Payloads)
	keys := writeFile(t, v.Files[keysPath])
	proof := writeFile(t, string(proofJSON(t, vectorProof(t, v, 2, 5))))

	tests := []struct {
		name string
		args []string
		code int
	}{
		{"check intact", []string{"check", dir}, exitIntact},
		{"check pinned keys", []string{"check", dir, "--keys", keys}, exitIntact},
		{"check tampered", []string{"check", tamperedDir}, exitTampered},
		{"compare flags first", []string{"compare", "--checkpoint", held, dir}, exitIntact},
		{"compare tampered", []string{"compare", tamperedDir, "--checkpoint", held}, exitTampered},
		{"payloads", []string{"payloads", dir, "--export", export}, exitIntact},
		{"inclusion", []string{"inclusion", "--seq", "2", "--proof", proof, "--checkpoint", held, "--keys", keys}, exitIntact},
		{"inclusion without keys", []string{"inclusion", "--seq", "2", "--proof", proof, "--checkpoint", held}, exitError},
		{"missing dir", []string{"check", filepath.Join(dir, "nope")}, exitError},
		{"extra argument", []string{"check", dir, dir}, exitError},
		{"unknown flag", []string{"check", dir, "--nope"}, exitError},
		{"unknown command", []string{"verify", dir}, exitError},
		{"no command", nil, exitError},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if code, stdout, stderr := runCLI(t, tt.args...); code != tt.code {
				t.Fatalf("exit %d, want %d\nstdout:\n%s\nstderr:\n%s", code, tt.code, stdout, stderr)
			}
		})
	}
}

func TestRunJSONReportAndLog(t *testing.T) {
	v := loadVector(t)
	tampered := maps.Clone(v.Files)
	delete(tampered, secondSeal)
	code, stdout, stderr := runCLI(t, "check", writeTree(t, tampered), "--json")
	if code != exitTampered {
		t.Fatalf("exit %d\n%s", code, stderr)
	}
	var r report
	if err := json.Unmarshal([]byte(stdout), &r); err != nil {
		t.Fatal(err)
	}
	if r.Command != "check" || r.Result != resultTampered || r.FirstBadSeq == nil || *r.FirstBadSeq != 3 || r.Findings[0].Code != codeMissingEntries {
		t.Fatalf("report %+v", r)
	}
	var log map[string]any
	if err := json.Unmarshal([]byte(stderr), &log); err != nil {
		t.Fatalf("stderr is not one JSON log line: %q", stderr)
	}
	for key, want := range map[string]any{"event": "verify_result", "component": "verify", "level": "info", "result": "tampered", "first_bad_seq": 3.0} {
		if log[key] != want {
			t.Fatalf("log %s = %v, want %v (%v)", key, log[key], want, log)
		}
	}
	if id, _ := log["request_id"].(string); id == "" {
		t.Fatalf("log has no request_id: %v", log)
	}
}

func TestRunErrorJSON(t *testing.T) {
	code, stdout, stderr := runCLI(t, "check", t.TempDir(), "--json")
	var r report
	if err := json.Unmarshal([]byte(stdout), &r); err != nil {
		t.Fatal(err)
	}
	if code != exitError || r.Result != resultError || r.ErrorCode != codeInvalidKeys || !strings.Contains(stderr, `"event":"verify_fail"`) {
		t.Fatalf("exit %d report %+v stderr %s", code, r, stderr)
	}
}
