package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
)

type result string

const (
	resultIntact   result = "intact"
	resultTampered result = "tampered"
	resultError    result = "error"
	resultCloned   result = "cloned"
)

const (
	exitIntact   = 0
	exitTampered = 1
	exitError    = 2
)

// finding codes are part of the --json contract
const (
	codeUnexpectedFile    = "unexpected_file"
	codePubMismatch       = "pub_mismatch"
	codeMissingCheckpoint = "missing_checkpoint"
	codeBadCheckpoint     = "bad_checkpoint"
	codeSizeMismatch      = "size_mismatch"
	codeOriginMismatch    = "origin_mismatch"
	codeLatestMismatch    = "latest_mismatch"
	codeSeqGap            = "seq_gap"
	codeSeqDuplicate      = "seq_duplicate"
	codeBadEntry          = "bad_entry"
	codeLeafMismatch      = "leaf_mismatch"
	codeRootMismatch      = "root_mismatch"
	codeMissingEntries    = "missing_entries"
	codeUnsealedEntries   = "unsealed_entries"
	codeHeldBeyondRepo    = "held_beyond_repo"
	codeHeldMismatch      = "held_mismatch"
	codePayloadMismatch   = "payload_mismatch"
	codePayloadMissing    = "payload_missing"
	codeProofMismatch     = "proof_mismatch"
	codeBadCosig          = "bad_cosig"
	codeMissingCosig      = "missing_cosig"
)

// error codes for exit 2, also in the verify_fail log event
const (
	codeInvalidArgs       = "invalid_args"
	codeReadFailed        = "read_failed"
	codeInvalidKeys       = "invalid_keys"
	codeInvalidCheckpoint = "invalid_checkpoint"
	codeInvalidProof      = "invalid_proof"
	codeInvalidExport     = "invalid_export"
	codeGitFailed         = "git_failed"
	codeInternal          = "internal_error"
)

type finding struct {
	Code string `json:"code"`
	// first seq the finding leaves unproven; absent when it is not about entries
	Seq   *uint64 `json:"seq,omitempty"`
	ToSeq *uint64 `json:"to_seq,omitempty"`
	Path  string  `json:"path,omitempty"`
	// human text, not a contract
	Message string `json:"message"`
}

// latest checkpoint size a pinned external witness cosigned
type witnessCosig struct {
	Witness string `json:"witness"`
	Size    uint64 `json:"size"`
}

type heldCheckpoint struct {
	Size     uint64   `json:"size"`
	Root     string   `json:"root"`
	SignedBy []string `json:"signed_by"`
	Match    bool     `json:"match"`
}

type report struct {
	Command   string `json:"command"`
	Result    result `json:"result"`
	Repo      string `json:"repo,omitempty"`
	Remote    string `json:"remote,omitempty"`
	CommitSHA string `json:"commit_sha,omitempty"`
	Origin    string `json:"origin,omitempty"`
	// latest checkpoint size in the repo, or the checkpoint size for inclusion
	Size        uint64 `json:"size"`
	Checkpoints int    `json:"checkpoints,omitempty"`
	// only with --witness
	Cosigned []witnessCosig `json:"cosigned,omitempty"`
	// lowest seq not proven intact
	FirstBadSeq     *uint64         `json:"first_bad_seq,omitempty"`
	Findings        []finding       `json:"findings"`
	Held            *heldCheckpoint `json:"held,omitempty"`
	PayloadsChecked *int            `json:"payloads_checked,omitempty"`
	Seq             *uint64         `json:"seq,omitempty"`
	LeafHash        string          `json:"leaf_hash,omitempty"`
	ErrorCode       string          `json:"error_code,omitempty"`
	Error           string          `json:"error,omitempty"`
}

type cliError struct {
	code string
	err  error
}

func (e *cliError) Error() string { return e.err.Error() }

func (e *cliError) Unwrap() error { return e.err }

func fail(code, format string, args ...any) error {
	return &cliError{code: code, err: fmt.Errorf(format, args...)}
}

func errorCode(err error) string {
	var e *cliError
	if errors.As(err, &e) {
		return e.code
	}
	return codeInternal
}

func seqFinding(code string, seq uint64, path, message string) finding {
	return finding{Code: code, Seq: &seq, Path: path, Message: message}
}

func rangeFinding(code string, from, to uint64, path, message string) finding {
	return finding{Code: code, Seq: &from, ToSeq: &to, Path: path, Message: message}
}

func fileFinding(code, path, message string) finding {
	return finding{Code: code, Path: path, Message: message}
}

func (r *report) finish(err error) {
	if err != nil {
		r.Result, r.ErrorCode, r.Error = resultError, errorCode(err), err.Error()
	}
	if r.Findings == nil {
		r.Findings = []finding{}
	}
	// findings without a seq sort last
	slices.SortStableFunc(r.Findings, func(a, b finding) int {
		switch {
		case a.Seq == nil || b.Seq == nil:
			return cmp.Compare(boolRank(a.Seq == nil), boolRank(b.Seq == nil))
		default:
			return cmp.Compare(*a.Seq, *b.Seq)
		}
	})
	if r.Result != "" {
		return
	}
	r.Result = resultIntact
	if len(r.Findings) > 0 {
		r.Result, r.FirstBadSeq = resultTampered, r.Findings[0].Seq
	}
}

func boolRank(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (r report) exitCode() int {
	switch r.Result {
	case resultError:
		return exitError
	case resultTampered:
		return exitTampered
	default:
		return exitIntact
	}
}

func writeReport(w io.Writer, r report, asJSON bool) error {
	if asJSON {
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		return enc.Encode(r)
	}
	_, err := io.WriteString(w, humanReport(r))
	return err
}

func humanReport(r report) string {
	var b strings.Builder
	row := func(key, value string) {
		if value != "" {
			fmt.Fprintf(&b, "%-12s %s\n", key, value)
		}
	}
	row("repo", r.Repo)
	row("remote", r.Remote)
	row("commit", r.CommitSHA)
	row("origin", r.Origin)
	if r.Result == resultCloned {
		row("next", "ledger-verify check "+r.Repo)
		return b.String()
	}
	row("size", fmt.Sprint(r.Size))
	if r.Checkpoints > 0 {
		row("checkpoints", fmt.Sprint(r.Checkpoints))
	}
	if len(r.Cosigned) > 0 {
		cosigned := make([]string, len(r.Cosigned))
		for i, c := range r.Cosigned {
			cosigned[i] = fmt.Sprintf("%s at size %d", c.Witness, c.Size)
		}
		row("cosigned", strings.Join(cosigned, ", "))
	}
	if r.Seq != nil {
		row("seq", fmt.Sprint(*r.Seq))
	}
	row("leaf hash", r.LeafHash)
	if h := r.Held; h != nil {
		match := "differs from repo"
		if h.Match {
			match = "matches repo"
		}
		row("held", fmt.Sprintf("size %d root %s, signed by %s; %s", h.Size, h.Root, strings.Join(h.SignedBy, ", "), match))
	}
	if r.PayloadsChecked != nil {
		row("payloads", fmt.Sprintf("%d checked", *r.PayloadsChecked))
	}
	status := strings.ToUpper(string(r.Result))
	if r.FirstBadSeq != nil {
		status += fmt.Sprintf(" (first bad seq %d)", *r.FirstBadSeq)
	}
	row("result", status)
	for _, f := range r.Findings {
		fmt.Fprintf(&b, "  - %s%s: %s\n", findingWhere(f), f.Code, f.Message)
	}
	return b.String()
}

func findingWhere(f finding) string {
	var parts []string
	switch {
	case f.Seq != nil && f.ToSeq != nil && *f.ToSeq != *f.Seq:
		parts = append(parts, fmt.Sprintf("seq %d..%d", *f.Seq, *f.ToSeq))
	case f.Seq != nil:
		parts = append(parts, fmt.Sprintf("seq %d", *f.Seq))
	}
	if f.Path != "" {
		parts = append(parts, f.Path)
	}
	if len(parts) == 0 {
		return ""
	}
	return strings.Join(parts, " ") + " "
}
