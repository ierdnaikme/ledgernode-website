// Package ratelimit provides a small bounded fixed-window limiter for HTTP callers. It is copied
// from ln-connector's internal/ratelimit, without the authentication backoff that lnweb does not
// use.
package ratelimit

import (
	"crypto/sha256"
	"encoding/hex"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const tailscaleUserLoginHeader = "Tailscale-User-Login"

type windowEntry struct {
	started time.Time
	count   int
}

// Limiter counts requests per key in fixed windows and holds at most maxEntries keys.
type Limiter struct {
	mutex      sync.Mutex
	now        func() time.Time
	burst      int
	window     time.Duration
	maxEntries int
	entries    map[string]windowEntry
}

// New returns a limiter that allows burst requests per key in each window. A nil now means
// time.Now. A non-positive burst, window or maxEntries takes the default (10, one minute, 1024).
func New(now func() time.Time, burst int, window time.Duration, maxEntries int) *Limiter {
	if now == nil {
		now = time.Now
	}
	if burst <= 0 {
		burst = 10
	}
	if window <= 0 {
		window = time.Minute
	}
	if maxEntries <= 0 {
		maxEntries = 1024
	}

	return &Limiter{
		now:        now,
		burst:      burst,
		window:     window,
		maxEntries: maxEntries,
		entries:    make(map[string]windowEntry),
	}
}

// AllowKey counts one request for an already canonical key and reports whether it is within the
// limit. When the table is full of live windows, a new key is refused: memory stays bounded and the
// refusal is a 429, not an eviction of someone else's counter.
func (l *Limiter) AllowKey(key string) bool {
	now := l.now()
	l.mutex.Lock()
	defer l.mutex.Unlock()
	entry, exists := l.entries[key]
	if entry.started.IsZero() || now.Before(entry.started) || now.Sub(entry.started) >= l.window {
		entry = windowEntry{started: now}
	}
	if !exists && len(l.entries) >= l.maxEntries {
		for candidateKey, candidate := range l.entries {
			if now.Sub(candidate.started) >= l.window {
				delete(l.entries, candidateKey)
			}
		}
		if len(l.entries) >= l.maxEntries {
			return false
		}
	}
	entry.count++
	l.entries[key] = entry

	return entry.count <= l.burst
}

// EntryCount returns the number of keys the limiter holds.
func (l *Limiter) EntryCount() int {
	l.mutex.Lock()
	defer l.mutex.Unlock()

	return len(l.entries)
}

// SourceKey identifies a caller without trusting client-supplied forwarding headers. Tailscale
// Serve's authenticated user header is accepted only on a Unix socket or from a loopback peer, which
// stops a direct network client from spoofing it. The login is hashed before it leaves this
// function, so a key in a log or a map is not an email address. Everything else is keyed by the
// remote IP.
//
// On a Unix socket every caller is Serve, which writes both headers itself, so a device without a
// user (a tagged one) is keyed by the X-Forwarded-For that Serve wrote. On a loopback port that
// header is ignored, and the user header holds only as far as nothing but Serve reaches the port:
// with userspace networking the whole tailnet does.
func SourceKey(request *http.Request) string {
	if local, ok := request.Context().Value(http.LocalAddrContextKey).(net.Addr); ok && local.Network() == "unix" {
		if key, ok := loginKey(request); ok {
			return key
		}

		return "ip:" + forwardedFor(request)
	}
	host, _, err := net.SplitHostPort(request.RemoteAddr)
	if err != nil {
		host = request.RemoteAddr
	}
	parsed := net.ParseIP(strings.Trim(host, "[]"))
	if parsed != nil && parsed.IsLoopback() {
		if key, ok := loginKey(request); ok {
			return key
		}
	}

	return "ip:" + host
}

func loginKey(request *http.Request) (string, bool) {
	values := request.Header.Values(tailscaleUserLoginHeader)
	if len(values) != 1 || !validIdentity(values[0]) {
		return "", false
	}
	digest := sha256.Sum256([]byte(values[0]))

	return "tailscale:" + hex.EncodeToString(digest[:]), true
}

// forwardedFor is the peer Serve names, or "unknown", one shared key, when it names none.
func forwardedFor(request *http.Request) string {
	values := request.Header.Values("X-Forwarded-For")
	if len(values) != 1 {
		return "unknown"
	}
	address, err := netip.ParseAddr(values[0])
	if err != nil {
		return "unknown"
	}

	return address.Unmap().WithZone("").String()
}

func validIdentity(value string) bool {
	if value == "" || len(value) > 320 || !utf8.ValidString(value) ||
		strings.TrimSpace(value) != value || strings.Contains(value, ",") {
		return false
	}
	for _, character := range value {
		if character < 0x20 || character == 0x7f {
			return false
		}
	}

	return true
}
