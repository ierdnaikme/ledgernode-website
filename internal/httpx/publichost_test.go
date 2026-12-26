package httpx_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

const publicName = "mac.example.ts.net"

func publicHostHandler(t *testing.T, public string) http.Handler {
	t.Helper()
	config := httpx.Config{
		Assets: fstest.MapFS{"index.html": {Data: []byte("<!doctype html>")}},
		Routes: []httpx.Route{{Pattern: "GET /v1/ping", Class: httpx.ClassDefault, Handler: func(writer http.ResponseWriter, _ *http.Request) {
			writer.WriteHeader(http.StatusOK)
		}}},
	}
	if public != "" {
		config.OriginAllowed = httpx.PublicOrigin(public)
	}
	api, err := httpx.New(config)
	if err != nil {
		t.Fatal(err)
	}

	return httpx.RequireHost(public, api)
}

func TestHostAndOriginAllowlist(t *testing.T) {
	const tailnet = "mac.example.ts.net"
	for _, test := range []struct {
		name      string
		public    string // the --public-host value; empty means the flag is absent
		host      string
		origin    string
		tailscale bool
		path      string
		want      int
	}{
		{name: "no flag, loopback", host: "127.0.0.1:8080", want: 200},
		{name: "no flag, loopback with own origin", host: "localhost:8080", origin: "http://localhost:8080", want: 200},
		{name: "no flag, tailnet host", host: tailnet, want: 421},
		{name: "no flag, tailnet host :443", host: tailnet + ":443", want: 421},
		{name: "no flag, tailscale header on loopback", host: "127.0.0.1:8080", tailscale: true, want: 421},
		{name: "no flag, rebinding host", host: "attacker.example:8080", want: 421},
		{name: "flag, tailnet host", public: publicName, host: tailnet, want: 200},
		{name: "flag, tailnet host with tailscale header", public: publicName, host: tailnet, tailscale: true, want: 200},
		{name: "flag, host :443", public: publicName, host: tailnet + ":443", want: 200},
		{name: "flag, host upper case", public: publicName, host: "MAC.Example.TS.net", want: 200},
		{name: "flag, host :8443", public: publicName, host: tailnet + ":8443", want: 421},
		{name: "flag, host :80", public: publicName, host: tailnet + ":80", want: 421},
		{name: "flag, host empty port", public: publicName, host: tailnet + ":", want: 421},
		{name: "flag, trailing dot", public: publicName, host: tailnet + ".", want: 421},
		{name: "flag, other name", public: publicName, host: "other.example.ts.net", want: 421},
		{name: "flag, prefixed name", public: publicName, host: "evil." + tailnet, want: 421},
		{name: "flag, rebinding host", public: publicName, host: "attacker.example", want: 421},
		{name: "flag, empty host", public: publicName, host: "", want: 421},
		{name: "flag, loopback on API refused", public: publicName, host: "127.0.0.1:8080", want: 421},
		{name: "flag, loopback localhost on API refused", public: publicName, host: "localhost:8080", want: 421},
		{name: "flag, loopback on page refused", public: publicName, host: "127.0.0.1:8080", path: "/", want: 421},
		{name: "flag, tailscale header on loopback", public: publicName, host: "127.0.0.1:8080", tailscale: true, want: 421},
		{name: "flag, tailscale header on loopback healthz", public: publicName, host: "127.0.0.1:8080", path: "/healthz", tailscale: true, want: 421},
		{name: "flag, tailscale header on localhost", public: publicName, host: "localhost:8080", tailscale: true, want: 421},
		{name: "flag, public origin on public host", public: publicName, host: tailnet, origin: "https://" + tailnet, want: 200},
		{name: "flag, public origin with :443 host", public: publicName, host: tailnet + ":443", origin: "https://" + tailnet, want: 200},
		{name: "flag, mixed case public arg", public: "Mac.Example.TS.net", host: tailnet, origin: "https://" + tailnet, want: 200},
		{name: "flag, http origin on public host", public: publicName, host: tailnet, origin: "http://" + tailnet, want: 403},
		{name: "flag, origin with port", public: publicName, host: tailnet, origin: "https://" + tailnet + ":443", want: 403},
		{name: "flag, upper case origin", public: publicName, host: tailnet, origin: "https://MAC.example.ts.net", want: 403},
		{name: "flag, foreign origin on public host", public: publicName, host: tailnet, origin: "https://attacker.example", want: 403},
		{name: "flag, loopback origin on public host", public: publicName, host: tailnet, origin: "http://localhost:8080", want: 403},
		{name: "flag, public origin on loopback host", public: publicName, host: "localhost:8080", origin: "https://" + tailnet, want: 421},
		{name: "flag, loopback origin on loopback host", public: publicName, host: "localhost:8080", origin: "http://localhost:8080", want: 421},
		{name: "no flag, foreign origin", host: "localhost:8080", origin: "https://attacker.example", want: 403},
		{name: "no flag, tailnet origin", host: "localhost:8080", origin: "https://" + tailnet, want: 403},
		{name: "flag, healthz on public host", public: publicName, host: tailnet, path: "/healthz", want: 421},
		{name: "flag, healthz on loopback", public: publicName, host: "127.0.0.1:8080", path: "/healthz", want: 200},
		{name: "flag, page on public host", public: publicName, host: tailnet, path: "/", want: 200},
	} {
		t.Run(test.name, func(t *testing.T) {
			path := test.path
			if path == "" {
				path = "/v1/ping"
			}
			request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
			request.Host = test.host
			if test.origin != "" {
				request.Header.Set("Origin", test.origin)
			}
			if test.tailscale {
				request.Header.Set("Tailscale-User-Login", "someone@example.com")
			}
			recorder := httptest.NewRecorder()
			publicHostHandler(t, test.public).ServeHTTP(recorder, request)
			if recorder.Code != test.want {
				t.Fatalf("Host %q Origin %q: status %d, want %d", test.host, test.origin, recorder.Code, test.want)
			}
			if got := recorder.Header().Get("Content-Security-Policy"); got != httpx.ContentSecurityPolicy {
				t.Errorf("CSP %q", got)
			}
			wantHSTS := test.public != "" && test.want != 421 && httpx.IsPublicHost(test.public, test.host)
			if got := recorder.Header().Get("Strict-Transport-Security"); (got != "") != wantHSTS {
				t.Errorf("HSTS = %q, want present=%v", got, wantHSTS)
			}
		})
	}
}

func TestValidatePublicHost(t *testing.T) {
	for _, good := range []string{"mac.example.ts.net", "ln-web.example.org", "a.b", "XN--80ak6aa92e.com"} {
		if got, err := httpx.ValidatePublicHost(good); err != nil || got != strings.ToLower(good) {
			t.Errorf("%q: %q, %v", good, got, err)
		}
	}
	for _, bad := range []string{
		"", "localhost", "mac", "https://mac.ts.net", "mac.ts.net:443", "mac.ts.net/", "mac.ts.net/path",
		"mac.ts.net.", ".mac.ts.net", "mac..ts.net", "user@mac.ts.net", "127.0.0.1", "::1", "[::1]", "100.101.102.103",
		"1.2.3.4.5", "-mac.ts.net", "mac-.ts.net", "mac_x.ts.net", "mac ts.net", strings.Repeat("a", 64) + ".net",
	} {
		if got, err := httpx.ValidatePublicHost(bad); err == nil {
			t.Errorf("%q accepted as %q", bad, got)
		}
	}
}
