package specenc

import (
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"strings"
)

// Frame is frame(x) = uint32_be(len(x)) || x.
func Frame(x []byte) []byte {
	out := make([]byte, 4, 4+len(x))
	binary.BigEndian.PutUint32(out, uint32(len(x))) //nolint:gosec // callers frame small values
	return append(out, x...)
}

// FrameAll concatenates the framed texts, in order.
func FrameAll(parts ...string) []byte {
	var out []byte
	for _, p := range parts {
		out = append(out, Frame([]byte(p))...)
	}

	return out
}

// Concat joins byte slices.
func Concat(parts ...[]byte) []byte {
	var out []byte
	for _, p := range parts {
		out = append(out, p...)
	}

	return out
}

// EncodeB64 is canonical unpadded base64url.
func EncodeB64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// DecodeB64 decodes canonical unpadded base64url that must hold exactly n bytes. It rejects
// padding, the standard alphabet, whitespace and non-zero trailing bits.
func DecodeB64(s string, n int) ([]byte, bool) {
	if len(s) != base64.RawURLEncoding.EncodedLen(n) {
		return nil, false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_'
		if !ok {
			return nil, false
		}
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil || len(b) != n {
		return nil, false
	}

	return b, true
}

// ValidUUID reports whether s is lowercase, hyphenated, canonical UUID text. The version nibble is
// not checked.
func ValidUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < 36; i++ {
		c := s[i]
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return false
			}

			continue
		}
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}

	return true
}

// UUIDBytes returns the 16 raw bytes of valid UUID text.
func UUIDBytes(s string) ([16]byte, bool) {
	var out [16]byte
	if !ValidUUID(s) {
		return out, false
	}
	raw := strings.ReplaceAll(s, "-", "")
	for i := 0; i < 16; i++ {
		out[i] = hexNibble(raw[2*i])<<4 | hexNibble(raw[2*i+1])
	}

	return out, true
}

func hexNibble(c byte) byte {
	if c >= 'a' {
		return c - 'a' + 10
	}

	return c - '0'
}

// ParseP256PublicKey checks a 65-byte SEC 1 uncompressed point that lies on the curve.
func ParseP256PublicKey(b []byte) (*ecdh.PublicKey, bool) {
	if len(b) != 65 || b[0] != 0x04 {
		return nil, false
	}
	key, err := ecdh.P256().NewPublicKey(b)
	if err != nil {
		return nil, false
	}

	return key, true
}

// KeyID is the SHA-256 of a public key's 65 bytes.
func KeyID(public []byte) [32]byte { return sha256.Sum256(public) }

// ValidLabel reports whether s is 1 to 64 bytes of printable ASCII with no leading or trailing
// space.
func ValidLabel(s string) bool {
	if len(s) < 1 || len(s) > 64 || s[0] == ' ' || s[len(s)-1] == ' ' {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}

	return true
}

// ValidOrigin checks the origin rule. With allowLoopback it also accepts http://localhost:<port>
// and http://127.0.0.1:<port>, which test tools use.
func ValidOrigin(s string, allowLoopback bool) bool {
	if host, ok := strings.CutPrefix(s, "https://"); ok {
		return validDNSName(host)
	}
	if !allowLoopback {
		return false
	}
	for _, prefix := range []string{"http://localhost:", "http://127.0.0.1:"} {
		if port, ok := strings.CutPrefix(s, prefix); ok {
			return validPort(port)
		}
	}

	return false
}

func validPort(p string) bool {
	if len(p) < 1 || len(p) > 5 || p[0] == '0' {
		return false
	}
	n := 0
	for i := 0; i < len(p); i++ {
		if p[i] < '0' || p[i] > '9' {
			return false
		}
		n = n*10 + int(p[i]-'0')
	}

	return n >= 1 && n <= 65535
}

func validDNSName(h string) bool {
	if len(h) < 3 || len(h) > 253 || !strings.Contains(h, ".") {
		return false
	}
	labels := strings.Split(h, ".")
	for _, label := range labels {
		if len(label) < 1 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
				return false
			}
		}
	}
	if last := labels[len(labels)-1]; last[0] >= '0' && last[0] <= '9' {
		return false
	}

	return true
}

// NewUUID returns a random lowercase version 4 UUID, which ValidUUID accepts.
func NewUUID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	const hexDigits = "0123456789abcdef"
	out := make([]byte, 0, 36)
	for i, v := range b {
		if i == 4 || i == 6 || i == 8 || i == 10 {
			out = append(out, '-')
		}
		out = append(out, hexDigits[v>>4], hexDigits[v&0x0f])
	}

	return string(out), nil
}
