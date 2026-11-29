package sdk

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

const testSecret = "sdk-secret"

var testReceipt = crypto.Receipt{EntityID: "e1", Seq: 0, LeafHash: "AA==", ReceivedAt: 1, PrevSize: 0}

type sentRequest struct {
	method, target, body string
	header               http.Header
}

type reply struct {
	status int
	body   string
	// drop the connection instead of replying
	hangUp bool
}

// scripted server: replies in order, records every request; handlers run on server goroutines
type stubServer struct {
	*httptest.Server
	mu      sync.Mutex
	replies []reply
	sent    []sentRequest
}

func newStub(t *testing.T, replies ...reply) *stubServer {
	t.Helper()
	s := &stubServer{replies: replies}
	s.Server = httptest.NewServer(http.HandlerFunc(s.handle))
	t.Cleanup(s.Close)
	return s
}

func (s *stubServer) handle(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	s.sent = append(s.sent, sentRequest{method: r.Method, target: r.RequestURI, body: string(body), header: r.Header.Clone()})
	n := len(s.sent)
	s.mu.Unlock()
	if n > len(s.replies) {
		http.Error(w, "unexpected request", http.StatusTeapot)
		return
	}
	rep := s.replies[n-1]
	if rep.hangUp {
		conn, _, err := http.NewResponseController(w).Hijack()
		if err == nil {
			_ = conn.Close()
		}
		return
	}
	w.WriteHeader(rep.status)
	_, _ = io.WriteString(w, rep.body)
}

func (s *stubServer) requests() []sentRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]sentRequest(nil), s.sent...)
}

func jsonReply(t *testing.T, status int, v any) reply {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return reply{status: status, body: string(b)}
}

func errReply(status int, code string) reply {
	return reply{status: status, body: `{"error":"` + code + `","message":"m-` + code + `","request_id":"x"}`}
}

func newClient(t *testing.T, s *stubServer, mode PayloadMode) *Client {
	t.Helper()
	c, err := New(Config{BaseURL: s.URL + "/", HMACSecret: testSecret, PayloadMode: mode})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func testEvent() Event {
	return Event{EventID: "ev-1", Type: "payment", TS: 1_764_400_000_000, Data: map[string]any{"amount": 5, "currency": "USD"}}
}

func decode(t *testing.T, text string) map[string]any {
	t.Helper()
	var v map[string]any
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		t.Fatalf("decode %q: %v", text, err)
	}
	return v
}

func checkSignature(t *testing.T, r sentRequest) {
	t.Helper()
	ts := r.header.Get(tsHeader)
	n, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || time.Since(time.Unix(n, 0)).Abs() > 5*time.Second {
		t.Errorf("ts %q not current", ts)
	}
	if want := sign([]byte(testSecret), ts, r.method, r.target, []byte(r.body)); r.header.Get(sigHeader) != want {
		t.Errorf("%s %s: bad signature", r.method, r.target)
	}
}

func apiError(t *testing.T, err error) *APIError {
	t.Helper()
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("err = %v, want *APIError", err)
	}
	return apiErr
}

func TestAppendSignsAndFillsEntityID(t *testing.T) {
	s := newStub(t, jsonReply(t, 200, testReceipt))
	got, err := newClient(t, s, "").Append(context.Background(), "e1", testEvent())
	if err != nil || got != testReceipt {
		t.Fatalf("got %+v, %v", got, err)
	}
	r := s.requests()[0]
	if r.method != http.MethodPost || r.target != "/v1/entities/e1/events" {
		t.Errorf("sent %s %s", r.method, r.target)
	}
	body := decode(t, r.body)
	if body["entity_id"] != "e1" || body["event_id"] != "ev-1" || body["type"] != "payment" {
		t.Errorf("body %v", body)
	}
	if _, ok := body["actor"]; ok {
		t.Errorf("empty optional field sent: %v", body)
	}
	if r.header.Get("Content-Type") != "application/json" || r.header.Get(requestIDHeader) == "" {
		t.Errorf("headers %v", r.header)
	}
	checkSignature(t, r)
}

func TestRoutesAndResponses(t *testing.T) {
	wantInit := crypto.InitResult{Repo: "entity-acct.42", Size: 0, HeadSHA: "abc"}
	proof := crypto.InclusionProofJSON{EntityID: "acct.42", Seq: 3, Size: 8, LeafHash: "AA==", Proof: []string{"AQ=="}}
	note := "origin\n0\nroot\n\nsig\n"
	second := testReceipt
	second.Seq = 1
	s := newStub(t,
		jsonReply(t, 200, wantInit),
		jsonReply(t, 200, map[string]any{"receipts": []crypto.Receipt{testReceipt, second}}),
		reply{status: 200, body: note},
		jsonReply(t, 200, proof),
		jsonReply(t, 200, map[string]int{"size": 8}),
	)
	c := newClient(t, s, "")
	ctx := context.Background()
	gotInit, err := c.Init(ctx, "acct.42", "w@example.com")
	if err != nil || gotInit != wantInit {
		t.Errorf("init %+v, %v", gotInit, err)
	}
	e2 := testEvent()
	e2.EventID = "ev-2"
	receipts, err := c.AppendBatch(ctx, "acct.42", []Event{testEvent(), e2})
	if err != nil || len(receipts) != 2 || receipts[1].Seq != 1 {
		t.Errorf("batch %+v, %v", receipts, err)
	}
	gotNote, err := c.GetCheckpoint(ctx, "acct.42")
	if err != nil || gotNote != note {
		t.Errorf("checkpoint %q, %v", gotNote, err)
	}
	gotProof, err := c.GetInclusionProof(ctx, "acct.42", 3, 8)
	if err != nil || !reflect.DeepEqual(gotProof, proof) {
		t.Errorf("proof %+v, %v", gotProof, err)
	}
	if size, err := c.ResendWitness(ctx, "acct.42"); err != nil || size != 8 {
		t.Errorf("resend %d, %v", size, err)
	}
	want := []string{
		"POST /v1/entities/acct.42/init",
		"POST /v1/entities/acct.42/events:batch",
		"GET /v1/entities/acct.42/checkpoint",
		"GET /v1/entities/acct.42/proof/inclusion?seq=3&size=8",
		"POST /v1/entities/acct.42/witness:resend",
	}
	sent := s.requests()
	for i, r := range sent {
		if got := r.method + " " + r.target; got != want[i] {
			t.Errorf("request %d = %s, want %s", i, got, want[i])
		}
		checkSignature(t, r)
	}
	if decode(t, sent[0].body)["witness_email"] != "w@example.com" {
		t.Errorf("init body %s", sent[0].body)
	}
	if sent[2].body != "" || sent[2].header.Get("Content-Type") != "" {
		t.Errorf("GET sent a body or content type")
	}
	var batch struct{ Events []Event }
	if err := json.Unmarshal([]byte(sent[1].body), &batch); err != nil || len(batch.Events) != 2 || batch.Events[1].EntityID != "acct.42" {
		t.Errorf("batch body %s", sent[1].body)
	}
}

func TestHashOnlySendsDataHash(t *testing.T) {
	s := newStub(t, jsonReply(t, 200, testReceipt), jsonReply(t, 200, testReceipt))
	c := newClient(t, s, PayloadHashOnly)
	ctx := context.Background()
	if _, err := c.Append(ctx, "e1", testEvent()); err != nil {
		t.Fatal(err)
	}
	noData := testEvent()
	noData.Data = nil
	if _, err := c.Append(ctx, "e1", noData); err != nil {
		t.Fatal(err)
	}
	want, err := crypto.DataHash([]byte(`{"currency":"USD","amount":5}`))
	if err != nil {
		t.Fatal(err)
	}
	sent := s.requests()
	data, _ := decode(t, sent[0].body)["data"].(map[string]any)
	if len(data) != 1 || data["sha256"] != want {
		t.Errorf("data = %v, want sha256 %s", data, want)
	}
	if _, ok := decode(t, sent[1].body)["data"]; ok {
		t.Errorf("absent data was sent: %s", sent[1].body)
	}
}

func TestRetriesKeepBodyAndRequestID(t *testing.T) {
	s := newStub(t, errReply(503, "x"), reply{hangUp: true}, errReply(429, "rate_limited"), jsonReply(t, 200, testReceipt))
	c, err := New(Config{BaseURL: s.URL, HMACSecret: testSecret, MaxAttempts: 4})
	if err != nil {
		t.Fatal(err)
	}
	got, err := c.Append(context.Background(), "e1", testEvent())
	if err != nil || got != testReceipt {
		t.Fatalf("got %+v, %v", got, err)
	}
	sent := s.requests()
	if len(sent) != 4 {
		t.Fatalf("%d requests, want 4", len(sent))
	}
	for _, r := range sent[1:] {
		if r.body != sent[0].body || r.header.Get(requestIDHeader) != sent[0].header.Get(requestIDHeader) {
			t.Errorf("retry changed body or request id")
		}
		checkSignature(t, r)
	}
}

func TestRetriesStopAfterMaxAttempts(t *testing.T) {
	s := newStub(t, errReply(502, "git_push_http"), errReply(503, "x"), errReply(500, "internal"))
	_, err := newClient(t, s, "").Append(context.Background(), "e1", testEvent())
	e := apiError(t, err)
	sent := s.requests()
	if len(sent) != 3 || e.Code != "internal" || e.Status != 500 || e.RequestID != sent[0].header.Get(requestIDHeader) {
		t.Errorf("%d requests, err %+v", len(sent), e)
	}
}

func TestNetworkErrorAfterRetries(t *testing.T) {
	s := newStub(t, reply{hangUp: true}, reply{hangUp: true}, reply{hangUp: true})
	_, err := newClient(t, s, "").Append(context.Background(), "e1", testEvent())
	if e := apiError(t, err); e.Code != CodeNetworkError || e.Status != 0 || e.Err == nil {
		t.Errorf("err %+v", e)
	}
}

func TestOtherClientErrorsFailAtOnce(t *testing.T) {
	s := newStub(t, errReply(409, "event_id_conflict"))
	_, err := newClient(t, s, "").Append(context.Background(), "e1", testEvent())
	e := apiError(t, err)
	if len(s.requests()) != 1 || e.Code != "event_id_conflict" || e.Message != "m-event_id_conflict" || e.Status != 409 {
		t.Errorf("err %+v", e)
	}
}

func TestUnexpectedResponses(t *testing.T) {
	s := newStub(t, reply{status: 404, body: "<html>"}, reply{status: 200, body: `{"seq":"0"}`})
	c := newClient(t, s, "")
	for i := range 2 {
		_, err := c.Append(context.Background(), "e1", testEvent())
		if e := apiError(t, err); e.Code != CodeUnexpectedResponse {
			t.Errorf("call %d: err %+v", i, e)
		}
	}
}

func TestMissingResponseFields(t *testing.T) {
	ctx := context.Background()
	calls := map[string]func(*Client) error{
		"init": func(c *Client) error { _, err := c.Init(ctx, "e1", "w@example.com"); return err },
		"append": func(c *Client) error {
			_, err := c.Append(ctx, "e1", testEvent())
			return err
		},
		"batch": func(c *Client) error {
			_, err := c.AppendBatch(ctx, "e1", []Event{testEvent()})
			return err
		},
		"proof":  func(c *Client) error { _, err := c.GetInclusionProof(ctx, "e1", 0, 1); return err },
		"resend": func(c *Client) error { _, err := c.ResendWitness(ctx, "e1"); return err },
	}
	const receipt = `"entity_id":"e1","seq":0,"leaf_hash":"AA==","received_at":1`
	tests := []struct {
		call, body string
		ok         bool
	}{
		{"init", `{"repo":"entity-e1","size":0}`, false},
		{"init", `{"repo":"entity-e1","size":0,"head_sha":null}`, false},
		{"init", `{"repo":"entity-e1","size":0,"head_sha":"a","added_later":1}`, true},
		{"append", `{` + receipt + `}`, false},
		{"append", `null`, false},
		{"append", `{` + receipt + `,"prev_size":0}`, true},
		{"batch", `{}`, false},
		{"batch", `{"receipts":[{` + receipt + `}]}`, false},
		{"batch", `{"receipts":[{` + receipt + `,"prev_size":0}]}`, true},
		{"proof", `{"entity_id":"e1","seq":0,"size":1,"leaf_hash":"AA=="}`, false},
		{"proof", `{"entity_id":"e1","seq":0,"size":1,"leaf_hash":"AA==","proof":[]}`, true},
		{"resend", `{}`, false},
		{"resend", `{"size":0}`, true},
	}
	for _, tt := range tests {
		s := newStub(t, reply{status: 200, body: tt.body})
		err := calls[tt.call](newClient(t, s, ""))
		if tt.ok {
			if err != nil {
				t.Errorf("%s %s: %v", tt.call, tt.body, err)
			}
			continue
		}
		if e := apiError(t, err); e.Code != CodeUnexpectedResponse || e.RequestID == "" {
			t.Errorf("%s %s: err %+v", tt.call, tt.body, e)
		}
	}
}

func TestCanceledContextStopsRetrying(t *testing.T) {
	s := newStub(t, errReply(503, "x"), errReply(503, "x"), errReply(503, "x"))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := newClient(t, s, "").Append(ctx, "e1", testEvent())
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
	if n := len(s.requests()); n != 0 {
		t.Errorf("%d requests sent after cancel", n)
	}
}

func TestNewRejectsInvalidConfig(t *testing.T) {
	bad := []Config{
		{BaseURL: "not a url", HMACSecret: testSecret},
		{BaseURL: "https://x", HMACSecret: ""},
		{BaseURL: "https://x", HMACSecret: testSecret, MaxAttempts: -1},
		{BaseURL: "https://x", HMACSecret: testSecret, PayloadMode: "zip"},
	}
	for _, cfg := range bad {
		if _, err := New(cfg); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%+v: err = %v, want ErrInvalidConfig", cfg, err)
		}
	}
}
