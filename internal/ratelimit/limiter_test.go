package ratelimit_test

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/ratelimit"
)

type clock struct{ now time.Time }

func (c *clock) Now() time.Time { return c.now }

func TestWindowAndBurst(t *testing.T) {
	c := &clock{now: time.Unix(1000, 0)}
	limiter := ratelimit.New(c.Now, 3, time.Minute, 10)
	for i := 1; i <= 3; i++ {
		if !limiter.AllowKey("a") {
			t.Fatalf("request %d refused", i)
		}
	}
	if limiter.AllowKey("a") {
		t.Fatal("fourth request allowed")
	}
	if !limiter.AllowKey("b") {
		t.Fatal("another key shares the counter")
	}
	c.now = c.now.Add(time.Minute)
	if !limiter.AllowKey("a") {
		t.Fatal("a new window did not reset the counter")
	}
}

func TestBoundedMemory(t *testing.T) {
	c := &clock{now: time.Unix(1000, 0)}
	limiter := ratelimit.New(c.Now, 5, time.Minute, 4)
	for i := range 4 {
		if !limiter.AllowKey("k" + strconv.Itoa(i)) {
			t.Fatalf("key %d refused", i)
		}
	}
	if limiter.AllowKey("overflow") {
		t.Fatal("a fifth live key was admitted")
	}
	if limiter.EntryCount() != 4 {
		t.Fatalf("entries = %d, want 4", limiter.EntryCount())
	}
	if !limiter.AllowKey("k0") {
		t.Fatal("an existing key was refused when the table was full")
	}
	c.now = c.now.Add(2 * time.Minute)
	if !limiter.AllowKey("overflow") {
		t.Fatal("expired entries were not reclaimed")
	}
	if limiter.EntryCount() != 1 {
		t.Fatalf("entries = %d, want 1 after reclaiming", limiter.EntryCount())
	}
}

func TestSourceKey(t *testing.T) {
	request := func(remote string, login ...string) *http.Request {
		r := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
		r.RemoteAddr = remote
		for _, l := range login {
			r.Header.Add("Tailscale-User-Login", l)
		}

		return r
	}
	alice := ratelimit.SourceKey(request("127.0.0.1:1", "alice@example.com"))
	bob := ratelimit.SourceKey(request("[::1]:1", "bob@example.com"))
	plain := ratelimit.SourceKey(request("127.0.0.1:2"))
	if alice == bob || alice == plain || bob == plain {
		t.Fatalf("keys collide: %q %q %q", alice, bob, plain)
	}
	if alice != ratelimit.SourceKey(request("127.0.0.1:9", "alice@example.com")) {
		t.Fatal("the key depends on the port")
	}
	if plain != "ip:127.0.0.1" {
		t.Fatalf("plain = %q", plain)
	}
	// A direct (non-loopback) peer cannot choose its key.
	if got := ratelimit.SourceKey(request("203.0.113.5:1", "alice@example.com")); got != "ip:203.0.113.5" {
		t.Fatalf("spoofed header accepted: %q", got)
	}
	// An unusable header falls back to the address.
	for _, logins := range [][]string{{""}, {"a@b", "c@d"}, {"a,b"}, {" a@b"}, {"a\x01b"}} {
		if got := ratelimit.SourceKey(request("127.0.0.1:1", logins...)); got != "ip:127.0.0.1" {
			t.Errorf("logins %q: key %q", logins, got)
		}
	}
}

// On a Unix socket every request is from Tailscale Serve, which sets both headers itself.
func TestSourceKeyOnAUnixSocket(t *testing.T) {
	request := func(header http.Header) *http.Request {
		local := &net.UnixAddr{Name: "/run/lnweb/lnweb.sock", Net: "unix"}
		r := httptest.NewRequestWithContext(context.WithValue(t.Context(), http.LocalAddrContextKey, local), http.MethodGet, "/", nil)
		r.RemoteAddr = "@"
		r.Header = header

		return r
	}
	alice := ratelimit.SourceKey(request(http.Header{"Tailscale-User-Login": {"alice@example.com"}, "X-Forwarded-For": {"100.64.0.1"}}))
	if want := "tailscale:"; len(alice) != len(want)+64 || alice[:len(want)] != want {
		t.Fatalf("a user's key = %q", alice)
	}
	if other := ratelimit.SourceKey(request(http.Header{"Tailscale-User-Login": {"alice@example.com"}, "X-Forwarded-For": {"100.64.0.2"}})); other != alice {
		t.Error("two devices of one user have two keys")
	}
	for name, tc := range map[string]struct {
		header http.Header
		want   string
	}{
		"tagged device":     {http.Header{"X-Forwarded-For": {"100.64.0.3"}}, "ip:100.64.0.3"},
		"tagged, IPv6":      {http.Header{"X-Forwarded-For": {"fd7a:115c:a1e0::3"}}, "ip:fd7a:115c:a1e0::3"},
		"IPv4 in IPv6":      {http.Header{"X-Forwarded-For": {"::ffff:100.64.0.3"}}, "ip:100.64.0.3"},
		"no address":        {http.Header{}, "ip:unknown"},
		"a list":            {http.Header{"X-Forwarded-For": {"100.64.0.3, 100.64.0.4"}}, "ip:unknown"},
		"two headers":       {http.Header{"X-Forwarded-For": {"100.64.0.3", "100.64.0.4"}}, "ip:unknown"},
		"not an address":    {http.Header{"X-Forwarded-For": {"alice"}}, "ip:unknown"},
		"two logins":        {http.Header{"Tailscale-User-Login": {"a", "b"}, "X-Forwarded-For": {"100.64.0.3"}}, "ip:100.64.0.3"},
		"an unusable login": {http.Header{"Tailscale-User-Login": {"a,b"}, "X-Forwarded-For": {"100.64.0.3"}}, "ip:100.64.0.3"},
	} {
		if got := ratelimit.SourceKey(request(tc.header)); got != tc.want {
			t.Errorf("%s: key = %q, want %q", name, got, tc.want)
		}
	}
}

func TestForwardedForIsIgnoredOnALoopbackPort(t *testing.T) {
	r := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
	r.RemoteAddr = "127.0.0.1:1"
	r.Header.Set("X-Forwarded-For", "100.64.0.3")
	if got := ratelimit.SourceKey(r); got != "ip:127.0.0.1" {
		t.Errorf("key = %q", got)
	}
}
