package ratelimit_test

import (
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
