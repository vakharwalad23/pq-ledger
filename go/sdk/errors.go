package sdk

import (
	"errors"
	"fmt"
)

const (
	CodeNetworkError       = "network_error"
	CodeUnexpectedResponse = "unexpected_response"
)

var ErrInvalidConfig = errors.New("invalid_config")

// APIError is a failed call: a Worker error code, CodeNetworkError or CodeUnexpectedResponse.
type APIError struct {
	Code    string
	Message string
	// 0 when no HTTP response arrived
	Status int
	// quote it when reporting; it is the request_id in the Worker logs
	RequestID string
	Err       error
}

func (e *APIError) Error() string {
	return fmt.Sprintf("ledger %s (status %d, request %s): %s", e.Code, e.Status, e.RequestID, e.Message)
}

func (e *APIError) Unwrap() error {
	return e.Err
}
