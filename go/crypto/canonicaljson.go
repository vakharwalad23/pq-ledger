package crypto

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	unicodeEscapeLen = len(`\uXXXX`)
	lowSurrogateMin  = 0xdc00
	// ES Number::toString switches to exponent form outside these decimal-point positions
	maxPlainExponent = 21
	minPlainExponent = -6
)

// CanonicalJSON takes JSON text, not a Go value: encoding/json maps lone surrogates and invalid UTF-8 to U+FFFD, which JCS must reject.
func CanonicalJSON(data []byte) ([]byte, error) {
	if !utf8.Valid(data) || !json.Valid(data) {
		return nil, errorf(ErrInvalidJSON, "input is not valid UTF-8 JSON")
	}
	if err := checkSurrogateEscapes(data); err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidJSON, err)
	}
	var out bytes.Buffer
	if err := writeCanonical(&out, value); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// input is valid JSON, so every backslash starts an escape inside a string
func checkSurrogateEscapes(data []byte) error {
	for i := 0; i < len(data); i++ {
		if data[i] != '\\' {
			continue
		}
		r, ok := unicodeEscape(data[i:])
		if !ok {
			i++
			continue
		}
		i += unicodeEscapeLen - 1
		if !utf16.IsSurrogate(r) {
			continue
		}
		low, ok := unicodeEscape(data[i+1:])
		if r < lowSurrogateMin && ok && utf16.IsSurrogate(low) && low >= lowSurrogateMin {
			i += unicodeEscapeLen
			continue
		}
		return errorf(ErrInvalidJSON, "lone surrogate escape at byte %d", i)
	}
	return nil
}

func unicodeEscape(b []byte) (rune, bool) {
	if len(b) < unicodeEscapeLen || b[0] != '\\' || b[1] != 'u' {
		return 0, false
	}
	v, err := strconv.ParseUint(string(b[2:unicodeEscapeLen]), 16, 16)
	return rune(v), err == nil
}

func writeCanonical(out *bytes.Buffer, value any) error {
	switch v := value.(type) {
	case nil:
		out.WriteString("null")
	case bool:
		out.WriteString(strconv.FormatBool(v))
	case json.Number:
		n, err := canonicalNumber(v)
		if err != nil {
			return err
		}
		out.WriteString(n)
	case string:
		writeString(out, v)
	case []any:
		out.WriteByte('[')
		for i, item := range v {
			if i > 0 {
				out.WriteByte(',')
			}
			if err := writeCanonical(out, item); err != nil {
				return err
			}
		}
		out.WriteByte(']')
	case map[string]any:
		return writeObject(out, v)
	default:
		return errorf(ErrInvalidJSON, "unsupported value %T", value)
	}
	return nil
}

func writeObject(out *bytes.Buffer, members map[string]any) error {
	keys := slices.SortedFunc(maps.Keys(members), compareUTF16)
	out.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			out.WriteByte(',')
		}
		writeString(out, k)
		out.WriteByte(':')
		if err := writeCanonical(out, members[k]); err != nil {
			return err
		}
	}
	out.WriteByte('}')
	return nil
}

// JCS sorts keys by UTF-16 code units; UTF-8 byte order differs for code points above U+FFFF
func compareUTF16(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

// JSON.stringify escaping, which JCS adopts; encoding/json would also escape <, >, & and U+2028/9
func writeString(out *bytes.Buffer, s string) {
	out.WriteByte('"')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '"':
			out.WriteString(`\"`)
		case '\\':
			out.WriteString(`\\`)
		case '\b':
			out.WriteString(`\b`)
		case '\f':
			out.WriteString(`\f`)
		case '\n':
			out.WriteString(`\n`)
		case '\r':
			out.WriteString(`\r`)
		case '\t':
			out.WriteString(`\t`)
		default:
			if c < 0x20 {
				fmt.Fprintf(out, `\u%04x`, c)
			} else {
				out.WriteByte(c)
			}
		}
	}
	out.WriteByte('"')
}

// JS parses to the nearest double, overflow to Infinity (rejected) and underflow to 0, same as ParseFloat
func canonicalNumber(n json.Number) (string, error) {
	f, err := strconv.ParseFloat(n.String(), 64)
	if err != nil {
		return "", fmt.Errorf("%w: number %s: %w", ErrInvalidJSON, n, err)
	}
	return esNumberString(f)
}

// ES Number::toString over the shortest round-trip digits, which strconv also produces
func esNumberString(f float64) (string, error) {
	if f == 0 {
		return "0", nil
	}
	if f < 0 {
		s, err := esNumberString(-f)
		return "-" + s, err
	}
	mantissa, expText, _ := strings.Cut(strconv.FormatFloat(f, 'e', -1, 64), "e")
	exp, err := strconv.Atoi(expText)
	if err != nil {
		return "", fmt.Errorf("%w: number %v: %w", ErrInvalidJSON, f, err)
	}
	digits := strings.Replace(mantissa, ".", "", 1)
	k, n := len(digits), exp+1
	switch {
	case k <= n && n <= maxPlainExponent:
		return digits + strings.Repeat("0", n-k), nil
	case 0 < n && n <= maxPlainExponent:
		return digits[:n] + "." + digits[n:], nil
	case minPlainExponent < n && n <= 0:
		return "0." + strings.Repeat("0", -n) + digits, nil
	}
	sign := "+"
	if exp < 0 {
		sign, exp = "-", -exp
	}
	if k == 1 {
		return digits + "e" + sign + strconv.Itoa(exp), nil
	}
	return digits[:1] + "." + digits[1:] + "e" + sign + strconv.Itoa(exp), nil
}
