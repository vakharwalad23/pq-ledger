// Command ledger-verify clones and verifies PQ Ledger entity repos offline.
package main

import (
	"context"
	"crypto/rand"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

const (
	tokenEnv = "LEDGER_VERIFY_TOKEN"
	// same shape as JS toISOString, which the Worker logs use
	logTimeLayout = "2006-01-02T15:04:05.000Z"
)

const usageText = `usage: ledger-verify <command> [flags]

  clone <remote> [dir] --token <t>     clone an entity repo (token also from ` + tokenEnv + `)
  check <repo-dir>                     replay entries, recompute roots, verify every checkpoint
  compare <repo-dir> --checkpoint <f>  compare the repo with a held checkpoint (note or witness email)
  payloads <repo-dir> --export <f>     match hash_only leaves with exported events
  inclusion --seq <n> --proof <f> --checkpoint <f> --keys <f>
                                       verify one entry's inclusion proof

common flags: --json (report as JSON), --keys <keys.json> (trusted keys; default the repo's),
              --witness <vkey> (external witness whose checkpoints/<size>.cosig lines must verify; repeatable)
exit codes: 0 intact, 1 tampered, 2 error
`

type command struct {
	usage string
	run   func(fs *flag.FlagSet, args []string) (report, error)
}

type cli struct {
	ctx    context.Context
	stderr io.Writer
}

func main() {
	os.Exit(run(context.Background(), os.Args[1:], os.Stdout, os.Stderr))
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	start := time.Now()
	log := newLogger(stderr, rand.Text())
	if len(args) == 0 {
		fmt.Fprint(stderr, usageText)
		return exitError
	}
	c := cli{ctx: ctx, stderr: stderr}
	cmd, ok := c.commands()[args[0]]
	if !ok {
		fmt.Fprintf(stderr, "unknown command %q\n\n%s", args[0], usageText)
		return exitError
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	asJSON := fs.Bool("json", false, "print the report as JSON")
	r, err := cmd.run(fs, args[1:])
	r.Command = args[0]
	r.finish(err)
	// a human error report has nothing to show but the error, which goes to stderr
	if err != nil && !*asJSON {
		fmt.Fprintf(stderr, "error: %v\n", err)
	} else if writeErr := writeReport(stdout, r, *asJSON); writeErr != nil {
		err = writeErr
		r.finish(err)
	}
	if errorCode(err) == codeInvalidArgs {
		fmt.Fprintf(stderr, "usage: ledger-verify %s\n", cmd.usage)
		fs.SetOutput(stderr)
		fs.PrintDefaults()
	}
	logResult(log, r, err, time.Since(start))
	if err != nil {
		return exitError
	}
	return r.exitCode()
}

func (c cli) commands() map[string]command {
	return map[string]command{
		"clone":     {"clone <remote> [dir] --token <t>", c.clone},
		"check":     {"check <repo-dir> [--keys <file>]", c.check},
		"compare":   {"compare <repo-dir> --checkpoint <file> [--keys <file>]", c.compare},
		"payloads":  {"payloads <repo-dir> --export <file> [--keys <file>]", c.payloads},
		"inclusion": {"inclusion --seq <n> --proof <file> --checkpoint <file> --keys <file> [--leaf-hash <b64>]", c.inclusion},
	}
}

func (c cli) clone(fs *flag.FlagSet, args []string) (report, error) {
	token := fs.String("token", "", "read token from the audit-token response (default $"+tokenEnv+")")
	pos, err := parseArgs(fs, args, 1, 2)
	if err != nil {
		return report{}, err
	}
	in := cloneInput{remote: pos[0], token: *token}
	if len(pos) == 2 {
		in.dir = pos[1]
	}
	if in.token == "" {
		in.token = os.Getenv(tokenEnv)
	}
	out, err := cloneRepo(c.ctx, in, c.stderr)
	if err != nil {
		return report{}, err
	}
	return report{Result: resultCloned, Repo: out.dir, Remote: out.remote, CommitSHA: out.commit}, nil
}

func (c cli) check(fs *flag.FlagSet, args []string) (report, error) {
	trust := trustFlags(fs)
	pos, err := parseArgs(fs, args, 1, 1)
	if err != nil {
		return report{}, err
	}
	s, err := checkDir(pos[0], trust)
	if err != nil {
		return report{Repo: pos[0]}, err
	}
	return repoReport(pos[0], s), nil
}

func (c cli) compare(fs *flag.FlagSet, args []string) (report, error) {
	trust := trustFlags(fs)
	held := fs.String("checkpoint", "", "held checkpoint: signed note or saved witness email text")
	pos, err := parseArgs(fs, args, 1, 1)
	if err != nil {
		return report{}, err
	}
	text, err := readRequired(*held, "--checkpoint")
	if err != nil {
		return report{Repo: pos[0]}, err
	}
	note, err := extractNote(text)
	if err != nil {
		return report{Repo: pos[0]}, err
	}
	s, err := checkDir(pos[0], trust)
	if err != nil {
		return report{Repo: pos[0]}, err
	}
	h, err := compareHeld(s, note)
	r := repoReport(pos[0], s)
	r.Held = h
	return r, err
}

func (c cli) payloads(fs *flag.FlagSet, args []string) (report, error) {
	trust := trustFlags(fs)
	exportFile := fs.String("export", "", "JSONL export: one {\"seq\": n, \"event\": {...}} per line, data in clear")
	pos, err := parseArgs(fs, args, 1, 1)
	if err != nil {
		return report{}, err
	}
	export, err := readRequired(*exportFile, "--export")
	if err != nil {
		return report{Repo: pos[0]}, err
	}
	s, err := checkDir(pos[0], trust)
	if err != nil {
		return report{Repo: pos[0]}, err
	}
	checked, findings, err := checkPayloads(s.leaves, export)
	r := repoReport(pos[0], s)
	r.Findings = append(r.Findings, findings...)
	r.PayloadsChecked = &checked
	return r, err
}

func (c cli) inclusion(fs *flag.FlagSet, args []string) (report, error) {
	seq := fs.Uint64("seq", 0, "entry seq from the receipt")
	proofFile := fs.String("proof", "", "GET /proof/inclusion response")
	noteFile := fs.String("checkpoint", "", "signed checkpoint of the proof's size")
	keysFile := keysFlag(fs)
	leafHash := fs.String("leaf-hash", "", "leaf_hash from the stored receipt; must equal the proof's")
	if _, err := parseArgs(fs, args, 0, 0); err != nil {
		return report{}, err
	}
	if !isSet(fs, "seq") {
		return report{}, fail(codeInvalidArgs, "--seq is required")
	}
	if *keysFile == "" {
		return report{}, fail(codeInvalidArgs, "--keys is required: no repo to read keys from")
	}
	proof, err := readRequired(*proofFile, "--proof")
	if err != nil {
		return report{}, err
	}
	noteText, err := readRequired(*noteFile, "--checkpoint")
	if err != nil {
		return report{}, err
	}
	note, err := extractNote(noteText)
	if err != nil {
		return report{}, err
	}
	keys, err := readKeysFile(*keysFile)
	if err != nil {
		return report{}, err
	}
	return checkInclusion(inclusionInput{seq: *seq, proof: []byte(proof), note: note, keys: keys, receiptLeaf: *leafHash})
}

func keysFlag(fs *flag.FlagSet) *string {
	return fs.String("keys", "", "trusted keys.json, e.g. /.well-known/ledger-keys.json (default: the repo's keys/keys.json)")
}

// flag stops at the first positional; re-parse after each so flags may follow <repo-dir>
func parseArgs(fs *flag.FlagSet, args []string, minPos, maxPos int) ([]string, error) {
	var pos []string
	for {
		if err := fs.Parse(args); err != nil {
			return nil, fail(codeInvalidArgs, "%w", err)
		}
		if fs.NArg() == 0 {
			break
		}
		pos = append(pos, fs.Arg(0))
		args = fs.Args()[1:]
	}
	if len(pos) < minPos || len(pos) > maxPos {
		return nil, fail(codeInvalidArgs, "want %d to %d arguments, got %d", minPos, maxPos, len(pos))
	}
	return pos, nil
}

func isSet(fs *flag.FlagSet, name string) bool {
	set := false
	fs.Visit(func(f *flag.Flag) { set = set || f.Name == name })
	return set
}

type trust struct {
	keysFile  *string
	witnesses *vkeyList
}

type vkeyList []string

func (l *vkeyList) String() string { return strings.Join(*l, ",") }

func (l *vkeyList) Set(vkey string) error {
	*l = append(*l, vkey)
	return nil
}

func trustFlags(fs *flag.FlagSet) trust {
	t := trust{keysFile: keysFlag(fs), witnesses: &vkeyList{}}
	fs.Var(t.witnesses, "witness", "external witness vkey (Ed25519 0x04 or ML-DSA-44 0x06) whose cosignatures must verify; repeatable")
	return t
}

func checkDir(dir string, t trust) (*repoState, error) {
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return nil, fail(codeInvalidArgs, "%s is not a directory", dir)
	}
	var pinned []crypto.NoteVerifier
	if *t.keysFile != "" {
		keys, err := readKeysFile(*t.keysFile)
		if err != nil {
			return nil, err
		}
		pinned = keys
	}
	witnesses := make([]crypto.NoteVerifier, 0, len(*t.witnesses))
	for _, vkey := range *t.witnesses {
		w, err := crypto.CosignerFromVkey(vkey)
		if err != nil {
			return nil, fail(codeInvalidKeys, "--witness: %w", err)
		}
		witnesses = append(witnesses, w)
	}
	return checkRepo(os.DirFS(dir), pinned, witnesses)
}

func readKeysFile(path string) ([]crypto.NoteVerifier, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fail(codeReadFailed, "read keys: %w", err)
	}
	_, keys, err := parseKeys(data)
	return keys, err
}

func readRequired(path, flagName string) (string, error) {
	if path == "" {
		return "", fail(codeInvalidArgs, "%s is required", flagName)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fail(codeReadFailed, "read %s: %w", flagName, err)
	}
	return string(data), nil
}

func repoReport(dir string, s *repoState) report {
	return report{
		Repo: dir, Origin: s.origin, Size: s.latestSize(), Checkpoints: len(s.checkpoints),
		Cosigned: s.cosigned, Findings: s.findings,
	}
}

// JSON lines on stderr: ts, level, event, component, request_id (per run)
func newLogger(w io.Writer, requestID string) *slog.Logger {
	h := slog.NewJSONHandler(w, &slog.HandlerOptions{ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
		if len(groups) > 0 {
			return a
		}
		switch a.Key {
		case slog.TimeKey:
			return slog.String("ts", a.Value.Time().UTC().Format(logTimeLayout))
		case slog.LevelKey:
			return slog.String("level", strings.ToLower(a.Value.String()))
		case slog.MessageKey:
			return slog.String("event", a.Value.String())
		}
		return a
	}})
	return slog.New(h).With("component", "verify", "request_id", requestID)
}

func logResult(log *slog.Logger, r report, err error, elapsed time.Duration) {
	attrs := []any{"command", r.Command, "duration_ms", elapsed.Milliseconds()}
	if err != nil {
		log.Error("verify_fail", append(attrs, "error_code", r.ErrorCode, "error", r.Error)...)
		return
	}
	if r.Result == resultCloned {
		log.Info("clone_ok", append(attrs, "remote", r.Remote, "repo", r.Repo, "commit_sha", r.CommitSHA)...)
		return
	}
	attrs = append(attrs, "repo", r.Repo, "size", r.Size, "result", r.Result)
	if r.Seq != nil {
		attrs = append(attrs, "seq", *r.Seq)
	}
	if r.FirstBadSeq != nil {
		attrs = append(attrs, "first_bad_seq", *r.FirstBadSeq)
	}
	log.Info("verify_result", attrs...)
}
