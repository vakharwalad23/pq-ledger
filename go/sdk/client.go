package sdk

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	mrand "math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/vakharwalad23/pq-ledger/go/crypto"
)

type PayloadMode string

const (
	PayloadFull     PayloadMode = "full"
	PayloadHashOnly PayloadMode = "hash_only"
)

const (
	defaultMaxAttempts = 3
	defaultTimeout     = 10 * time.Second
	backoffBase        = 200 * time.Millisecond
	// largest Worker response is a signed note of a few KB; the cap only bounds a misbehaving endpoint
	maxResponseBytes = 4 << 20
	requestIDHeader  = "X-Request-Id"
	hashOnlyField    = "sha256"
)

// Event is the ledger envelope; EventID is the idempotency key, resending it with other content returns event_id_conflict.
type Event struct {
	EventID string `json:"event_id"`
	Type    string `json:"type"`
	// unix milliseconds
	TS int64 `json:"ts"`
	// defaults to the entityID argument
	EntityID string `json:"entity_id,omitempty"`
	Actor    string `json:"actor,omitempty"`
	IP       string `json:"ip,omitempty"`
	Device   string `json:"device,omitempty"`
	Data     any    `json:"data,omitempty"`
}

type Config struct {
	BaseURL    string
	HMACSecret string
	// default PayloadFull
	PayloadMode PayloadMode
	// default 3
	MaxAttempts int
	// default: 10 s timeout per attempt
	HTTPClient *http.Client
}

type Client struct {
	baseURL     string
	secret      []byte
	mode        PayloadMode
	maxAttempts int
	http        *http.Client
}

func New(cfg Config) (*Client, error) {
	u, err := url.Parse(cfg.BaseURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("%w: BaseURL is not an absolute URL", ErrInvalidConfig)
	}
	if cfg.HMACSecret == "" {
		return nil, fmt.Errorf("%w: HMACSecret is empty", ErrInvalidConfig)
	}
	c := &Client{
		baseURL:     strings.TrimRight(cfg.BaseURL, "/"),
		secret:      []byte(cfg.HMACSecret),
		mode:        cfg.PayloadMode,
		maxAttempts: cfg.MaxAttempts,
		http:        cfg.HTTPClient,
	}
	if c.mode == "" {
		c.mode = PayloadFull
	}
	if c.mode != PayloadFull && c.mode != PayloadHashOnly {
		return nil, fmt.Errorf("%w: PayloadMode %q", ErrInvalidConfig, c.mode)
	}
	if c.maxAttempts == 0 {
		c.maxAttempts = defaultMaxAttempts
	}
	if c.maxAttempts < 0 {
		return nil, fmt.Errorf("%w: MaxAttempts must be positive", ErrInvalidConfig)
	}
	if c.http == nil {
		c.http = &http.Client{Timeout: defaultTimeout}
	}
	return c, nil
}

// Init is idempotent: a second call updates the witness email.
func (c *Client) Init(ctx context.Context, entityID, witnessEmail string) (crypto.InitResult, error) {
	var out crypto.InitResult
	err := c.doJSON(ctx, http.MethodPost, entityPath(entityID)+"/init", map[string]string{"witness_email": witnessEmail}, &out, requireFields(initResultFields()))
	return out, err
}

func (c *Client) Append(ctx context.Context, entityID string, event Event) (crypto.Receipt, error) {
	var out crypto.Receipt
	env, err := c.envelope(entityID, event)
	if err != nil {
		return out, err
	}
	err = c.doJSON(ctx, http.MethodPost, entityPath(entityID)+"/events", env, &out, requireFields(receiptFields()))
	return out, err
}

// AppendBatch is atomic on the server: all events get receipts or none are stored.
func (c *Client) AppendBatch(ctx context.Context, entityID string, events []Event) ([]crypto.Receipt, error) {
	envs := make([]Event, len(events))
	for i, e := range events {
		env, err := c.envelope(entityID, e)
		if err != nil {
			return nil, fmt.Errorf("event %d: %w", i, err)
		}
		envs[i] = env
	}
	var out struct {
		Receipts []crypto.Receipt `json:"receipts"`
	}
	err := c.doJSON(ctx, http.MethodPost, entityPath(entityID)+"/events:batch", map[string][]Event{"events": envs}, &out, requireReceipts)
	return out.Receipts, err
}

// GetCheckpoint returns the latest signed note as text.
func (c *Client) GetCheckpoint(ctx context.Context, entityID string) (string, error) {
	body, err := c.do(ctx, http.MethodGet, entityPath(entityID)+"/checkpoint", nil, rand.Text())
	return string(body), err
}

func (c *Client) GetInclusionProof(ctx context.Context, entityID string, seq, size uint64) (crypto.InclusionProofJSON, error) {
	var out crypto.InclusionProofJSON
	query := url.Values{"seq": {strconv.FormatUint(seq, 10)}, "size": {strconv.FormatUint(size, 10)}}
	err := c.doJSON(ctx, http.MethodGet, entityPath(entityID)+"/proof/inclusion?"+query.Encode(), nil, &out, requireFields(inclusionProofFields()))
	return out, err
}

// ResendWitness emails the latest checkpoint to the witness address now and returns its size; a retried call can send it twice.
func (c *Client) ResendWitness(ctx context.Context, entityID string) (uint64, error) {
	var out struct {
		Size uint64 `json:"size"`
	}
	err := c.doJSON(ctx, http.MethodPost, entityPath(entityID)+"/witness:resend", nil, &out, requireFields(resendFields()))
	return out.Size, err
}

func (c *Client) envelope(entityID string, e Event) (Event, error) {
	if e.EntityID == "" {
		e.EntityID = entityID
	}
	if c.mode != PayloadHashOnly || e.Data == nil {
		return e, nil
	}
	raw, err := json.Marshal(e.Data)
	if err != nil {
		return Event{}, fmt.Errorf("marshal data: %w", err)
	}
	hash, err := crypto.DataHash(raw)
	if err != nil {
		return Event{}, fmt.Errorf("hash data: %w", err)
	}
	e.Data = map[string]string{hashOnlyField: hash}
	return e, nil
}

// missing names the first required field the body lacks, or returns ""
func (c *Client) doJSON(ctx context.Context, method, path string, in, out any, missing func([]byte) string) error {
	requestID := rand.Text()
	body, err := c.do(ctx, method, path, in, requestID)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(body, out); err != nil {
		return &APIError{Code: CodeUnexpectedResponse, Message: "decode response: " + err.Error(), Status: http.StatusOK, RequestID: requestID, Err: err}
	}
	if field := missing(body); field != "" {
		return &APIError{Code: CodeUnexpectedResponse, Message: "response has no " + field, Status: http.StatusOK, RequestID: requestID}
	}
	return nil
}

// same body and request id on every attempt, so the server dedupes on event_id and logs correlate
func (c *Client) do(ctx context.Context, method, path string, in any, requestID string) ([]byte, error) {
	var body []byte
	if in != nil {
		var err error
		if body, err = json.Marshal(in); err != nil {
			return nil, fmt.Errorf("marshal request: %w", err)
		}
	}
	u, err := url.Parse(c.baseURL + path)
	if err != nil {
		return nil, fmt.Errorf("request url: %w", err)
	}
	for attempt := 1; ; attempt++ {
		data, retry, err := c.attempt(ctx, method, u, body, requestID)
		if err == nil {
			return data, nil
		}
		if !retry || attempt >= c.maxAttempts {
			return nil, err
		}
		if waitErr := sleep(ctx, backoff(attempt)); waitErr != nil {
			return nil, errors.Join(err, waitErr)
		}
	}
}

// re-signed per attempt: a fresh timestamp keeps late retries inside the 300 s window
func (c *Client) attempt(ctx context.Context, method string, u *url.URL, body []byte, requestID string) ([]byte, bool, error) {
	req, err := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(body))
	if err != nil {
		return nil, false, fmt.Errorf("build request: %w", err)
	}
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	req.Header.Set(tsHeader, ts)
	req.Header.Set(sigHeader, sign(c.secret, ts, method, u.RequestURI(), body))
	req.Header.Set(requestIDHeader, requestID)
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, ctx.Err() == nil, &APIError{Code: CodeNetworkError, Message: err.Error(), RequestID: requestID, Err: err}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return nil, ctx.Err() == nil, &APIError{Code: CodeNetworkError, Message: err.Error(), Status: resp.StatusCode, RequestID: requestID, Err: err}
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return data, false, nil
	}
	return nil, retryable(resp.StatusCode), responseError(resp.StatusCode, data, requestID)
}

func entityPath(entityID string) string {
	return "/v1/entities/" + url.PathEscape(entityID)
}

func retryable(status int) bool {
	return status == http.StatusTooManyRequests || status >= http.StatusInternalServerError
}

// full jitter spreads retries from many clients hitting the same rate limit
func backoff(attempt int) time.Duration {
	return time.Duration(mrand.Float64() * float64(backoffBase<<(attempt-1)))
}

func sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func responseError(status int, body []byte, requestID string) error {
	var e struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(body, &e) != nil || e.Error == "" {
		return &APIError{Code: CodeUnexpectedResponse, Message: fmt.Sprintf("HTTP %d without an error body", status), Status: status, RequestID: requestID}
	}
	if e.Message == "" {
		e.Message = e.Error
	}
	return &APIError{Code: e.Error, Message: e.Message, Status: status, RequestID: requestID}
}
