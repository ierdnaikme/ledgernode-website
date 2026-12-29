package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const socketPublicHost = "ln-web.example.ts.net"

// startSocketServe runs serve on a Unix socket and returns its path.
func startSocketServe(t *testing.T) string {
	t.Helper()
	// t.TempDir is too long for a Unix socket path on macOS (104 bytes).
	dir, err := os.MkdirTemp("/tmp", "lnweb") //nolint:usetesting // see above
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "lnweb.sock")
	ctx, cancel := context.WithCancel(t.Context())
	stdout, stderr := &syncBuffer{}, &syncBuffer{}
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"serve", "--data-dir", t.TempDir(), "--listen", "unix:" + socket, "--public-host", socketPublicHost}, stdout, stderr)
	}()
	t.Cleanup(func() {
		cancel()
		if code := <-done; code != 0 {
			t.Errorf("serve exit = %d, %s", code, stderr.String())
		}
		if _, err := os.Stat(socket); !os.IsNotExist(err) {
			t.Errorf("serve left its socket behind: %v", err)
		}
	})
	want := "setup address: https://" + socketPublicHost + "/#setup="
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if strings.Contains(stdout.String(), want) {
			return socket
		}
	}
	t.Fatalf("server did not start: %q, %s", stdout.String(), stderr.String())

	return ""
}

// tailscaleServe stands in for `tailscale serve` in front of a socket, as Tailscale 1.106 behaves:
// it sends "Host: localhost", sets the X-Forwarded headers itself, removes the identity headers of
// the caller and adds its own for a device that a user signed in to.
func tailscaleServe(t *testing.T, socket, peer, login string) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(&httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme, r.Out.URL.Host, r.Out.Host = "http", "localhost", "localhost"
			r.Out.Header.Set("X-Forwarded-Host", r.In.Host)
			r.Out.Header.Set("X-Forwarded-Proto", "https")
			r.Out.Header.Set("X-Forwarded-For", peer)
			r.Out.Header.Del("Tailscale-User-Login")
			if login != "" {
				r.Out.Header.Set("Tailscale-User-Login", login)
			}
		},
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer

			return dialer.DialContext(ctx, "unix", socket)
		}},
	})
	t.Cleanup(server.Close)

	return server
}

func ask(t *testing.T, server *httptest.Server, method, path, host string, header map[string]string) int {
	t.Helper()
	var body io.Reader
	if method == http.MethodPost {
		body = strings.NewReader("{}")
	}
	request, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, body)
	if err != nil {
		t.Fatal(err)
	}
	request.Host = host
	for name, value := range header {
		request.Header.Set(name, value)
	}
	response, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	return response.StatusCode
}

func TestServeOnASocketAnswersTailscaleServeOnly(t *testing.T) {
	socket := startSocketServe(t)
	proxy := tailscaleServe(t, socket, "100.64.0.1", "alice@example.com")
	if status := ask(t, proxy, http.MethodGet, "/", socketPublicHost, nil); status != http.StatusOK {
		t.Errorf("the page through serve = %d, want 200", status)
	}
	origin := map[string]string{"Origin": "https://" + socketPublicHost}
	if status := ask(t, proxy, http.MethodGet, "/v1/status", socketPublicHost, origin); status != http.StatusOK {
		t.Errorf("GET /v1/status with the server's origin = %d, want 200", status)
	}
	if status := ask(t, proxy, http.MethodGet, "/v1/status", socketPublicHost, map[string]string{"Origin": "https://evil.example"}); status != http.StatusForbidden {
		t.Errorf("GET /v1/status with a foreign origin = %d, want 403", status)
	}
	for _, host := range []string{"localhost", "evil.example", socketPublicHost + ":8443"} {
		if status := ask(t, proxy, http.MethodGet, "/", host, map[string]string{"X-Forwarded-Host": socketPublicHost}); status != http.StatusMisdirectedRequest {
			t.Errorf("Host %s through serve = %d, want 421", host, status)
		}
	}
	if status := ask(t, proxy, http.MethodGet, "/healthz", socketPublicHost, nil); status != http.StatusMisdirectedRequest {
		t.Errorf("/healthz through serve = %d, want 421", status)
	}

	var out, errOut bytes.Buffer
	if code := run(t.Context(), []string{"healthcheck", "--url", "unix:" + socket}, &out, &errOut); code != 0 {
		t.Errorf("healthcheck = %d, %s", code, errOut.String())
	}
	if code := run(t.Context(), []string{"healthcheck", "--url", "unix:" + socket + ".missing"}, &out, &errOut); code != 1 {
		t.Errorf("healthcheck of a missing socket = %d, want 1", code)
	}
}

// A caller that writes its own identity headers stays in its one bucket: the 7th strict request of
// a minute is refused whatever login it claims.
func TestForgedIdentityDoesNotEscapeTheRateLimit(t *testing.T) {
	socket := startSocketServe(t)
	for _, caller := range []struct{ name, peer, login string }{
		{"a user's device", "100.64.0.1", "alice@example.com"},
		{"a tagged device", "100.64.0.2", ""},
	} {
		proxy := tailscaleServe(t, socket, caller.peer, caller.login)
		var last int
		for i := range 7 {
			forged := strconv.Itoa(i)
			last = ask(t, proxy, http.MethodPost, "/v1/claim", socketPublicHost, map[string]string{
				"Content-Type": "application/json", "Tailscale-User-Login": "forged-" + forged + "@example.com", "X-Forwarded-For": "100.64.1." + forged,
			})
			if i < 6 && last == http.StatusTooManyRequests {
				t.Fatalf("%s: request %d is already over the limit", caller.name, i+1)
			}
		}
		if last != http.StatusTooManyRequests {
			t.Errorf("%s: request 7 = %d, want 429", caller.name, last)
		}
	}
	// Another user is not held up by them.
	if status := ask(t, tailscaleServe(t, socket, "100.64.0.3", "bob@example.com"), http.MethodPost, "/v1/claim", socketPublicHost, map[string]string{"Content-Type": "application/json"}); status == http.StatusTooManyRequests {
		t.Error("another user shares the bucket")
	}
}

func TestServeOnASocketNeedsAPublicHost(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := run(t.Context(), []string{"serve", "--data-dir", t.TempDir(), "--listen", "unix:/tmp/never.sock"}, &stdout, &stderr)
	if code != 1 || !strings.Contains(stderr.String(), "needs --public-host") || stdout.Len() != 0 {
		t.Fatalf("code = %d, stdout = %q, stderr = %q", code, stdout.String(), stderr.String())
	}
}

func TestDefaultHealthEndpoints(t *testing.T) {
	existing := filepath.Join(t.TempDir(), "lnweb.sock")
	if got := defaultEndpoints(existing); len(got) != 1 || got[0] != defaultHealthURL {
		t.Errorf("without a socket: %v", got)
	}
	if err := os.WriteFile(existing, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := defaultEndpoints(existing); len(got) != 2 || got[0] != "unix:"+existing || got[1] != defaultHealthURL {
		t.Errorf("with a socket: %v", got)
	}
}
