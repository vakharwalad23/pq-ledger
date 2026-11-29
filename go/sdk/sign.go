package sdk

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
)

const (
	sigHeader = "X-Ledger-Sig"
	tsHeader  = "X-Ledger-Ts"
)

// covers method and target too, matching the Worker's checkHmac
func sign(secret []byte, ts, method, target string, body []byte) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(ts + "\n" + method + "\n" + target + "\n"))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}
