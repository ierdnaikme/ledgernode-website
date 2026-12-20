package httpx_test

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

func TestListenLoopbackRefusals(t *testing.T) {
	for _, address := range []string{
		"0.0.0.0:0", "100.101.102.103:0", ":0", "[::]:0", "example.com:0", "127.0.0.2:0", "localhost.:0", "nohostport",
	} {
		t.Run(address, func(t *testing.T) {
			listener, err := httpx.ListenLoopback(address)
			if err == nil {
				_ = listener.Close()
				t.Fatalf("ListenLoopback(%q) succeeded, want refusal", address)
			}
		})
	}
}

func TestListenLoopbackAccepts(t *testing.T) {
	for _, address := range []string{"127.0.0.1:0", "[::1]:0", "localhost:0"} {
		t.Run(address, func(t *testing.T) {
			listener, err := httpx.ListenLoopback(address)
			if err != nil {
				if address == "[::1]:0" {
					t.Skipf("IPv6 loopback unavailable: %v", err)
				}
				t.Fatal(err)
			}
			defer func() { _ = listener.Close() }()
			tcp, ok := listener.Addr().(*net.TCPAddr)
			if !ok || !tcp.IP.IsLoopback() {
				t.Fatalf("bound to non-loopback %v", listener.Addr())
			}
		})
	}
}

func testHandler() http.Handler {
	return httpx.NewHandler(fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><title>x</title>")},
		"app/x.js":   {Data: []byte("//")},
	})
}

func assertHeaders(t *testing.T, response *http.Response) {
	t.Helper()
	if got := response.Header.Get("Content-Security-Policy"); got != httpx.ContentSecurityPolicy {
		t.Errorf("CSP = %q", got)
	}
	if got := response.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q", got)
	}
	for _, name := range []string{
		"Referrer-Policy", "X-Content-Type-Options", "X-Frame-Options",
		"Cross-Origin-Opener-Policy", "Cross-Origin-Resource-Policy", "Permissions-Policy",
	} {
		if response.Header.Get(name) == "" {
			t.Errorf("missing header %s", name)
		}
	}
}

func TestCSPIsExact(t *testing.T) {
	const want = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; " +
		"img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; " +
		"base-uri 'none'; form-action 'none'"
	if httpx.ContentSecurityPolicy != want {
		t.Fatalf("CSP = %q", httpx.ContentSecurityPolicy)
	}
}

func TestReadMethods(t *testing.T) {
	tests := []struct {
		method, path string
		status       int
	}{
		{"GET", "/", 200}, {"HEAD", "/", 200},
		{"GET", "/healthz", 200}, {"HEAD", "/healthz", 200},
		{"GET", "/app/x.js", 200},
		{"GET", "/missing", 404}, {"HEAD", "/missing", 404},
		{"GET", "/app/", 404}, {"GET", "/app", 404},
	}
	for _, test := range tests {
		t.Run(test.method+test.path, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			testHandler().ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), test.method, test.path, nil))
			response := recorder.Result()
			defer func() { _ = response.Body.Close() }()
			if response.StatusCode != test.status {
				t.Fatalf("status = %d, want %d", response.StatusCode, test.status)
			}
			assertHeaders(t, response)
		})
	}
}

func TestOtherMethodsGet405(t *testing.T) {
	for _, method := range []string{"POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT", "BREW"} {
		for _, path := range []string{"/", "/healthz", "/missing"} {
			t.Run(method+path, func(t *testing.T) {
				recorder := httptest.NewRecorder()
				testHandler().ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), method, path, nil))
				response := recorder.Result()
				defer func() { _ = response.Body.Close() }()
				if response.StatusCode != http.StatusMethodNotAllowed {
					t.Fatalf("status = %d", response.StatusCode)
				}
				if got := response.Header.Get("Allow"); got != "GET, HEAD" {
					t.Errorf("Allow = %q", got)
				}
				if recorder.Body.String() != "method not allowed\n" {
					t.Errorf("body = %q", recorder.Body.String())
				}
				assertHeaders(t, response)
			})
		}
	}
}

func TestHealthBody(t *testing.T) {
	recorder := httptest.NewRecorder()
	testHandler().ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), "GET", "/healthz", nil))
	if recorder.Body.String() != httpx.HealthBody {
		t.Fatalf("body = %q", recorder.Body.String())
	}
}

func TestHeadHasNoBodyOverTheWire(t *testing.T) {
	server := httptest.NewServer(testHandler())
	defer server.Close()
	for _, path := range []string{"/", "/healthz", "/missing"} {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodHead, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(response.Body)
		_ = response.Body.Close()
		if len(body) != 0 {
			t.Errorf("HEAD %s returned %d body bytes", path, len(body))
		}
		assertHeaders(t, response)
	}
}

func TestRequireLoopbackHost(t *testing.T) {
	handler := httpx.RequireLoopbackHost(httpx.NewHandler(fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<!doctype html>")},
	}))
	for _, test := range []struct {
		host      string
		tailscale bool
		want      int
	}{
		{host: "127.0.0.1:8080", want: http.StatusOK},
		{host: "localhost:8080", want: http.StatusOK},
		{host: "LOCALHOST:8080", want: http.StatusOK},
		{host: "[::1]:8080", want: http.StatusOK},
		{host: "localhost", want: http.StatusOK},
		{host: "other-host.example.ts.net", want: http.StatusMisdirectedRequest},
		{host: "100.101.102.103:8080", want: http.StatusMisdirectedRequest},
		{host: "attacker.example:8080", want: http.StatusMisdirectedRequest},
		{host: "localhost.:8080", want: http.StatusMisdirectedRequest},
		{host: "127.0.0.2:8080", want: http.StatusMisdirectedRequest},
		{host: "", want: http.StatusMisdirectedRequest},
		{host: "localhost:8080", tailscale: true, want: http.StatusMisdirectedRequest},
	} {
		t.Run(test.host, func(t *testing.T) {
			request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
			request.Host = test.host
			if test.tailscale {
				request.Header.Set("Tailscale-User-Login", "someone@example.com")
			}
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, request)
			if recorder.Code != test.want {
				t.Fatalf("Host %q: status %d, want %d", test.host, recorder.Code, test.want)
			}
			if got := recorder.Header().Get("Content-Security-Policy"); got != httpx.ContentSecurityPolicy {
				t.Errorf("Host %q: CSP %q", test.host, got)
			}
			if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
				t.Errorf("Host %q: Cache-Control %q", test.host, got)
			}
		})
	}
}

func TestHiddenSegmentsAre404(t *testing.T) {
	handler := httpx.NewHandler(fstest.MapFS{
		"index.html":      {Data: []byte("<!doctype html>")},
		".keep":           {Data: nil},
		".secret":         {Data: []byte("s")},
		"app/.hidden.js":  {Data: []byte("//")},
		".git/config":     {Data: []byte("c")},
		"app/visible.js":  {Data: []byte("//")},
		"app.v2/file.mjs": {Data: []byte("//")},
	})
	tests := []struct {
		path   string
		status int
	}{
		{"/.keep", 404}, {"/.secret", 404}, {"/app/.hidden.js", 404}, {"/.git/config", 404},
		{"/.git/../.secret", 404}, {"/app/./.hidden.js", 404}, {"/%2ekeep", 404},
		{"/app/visible.js", 200}, {"/app.v2/file.mjs", 200}, {"/", 200},
	}
	for _, test := range tests {
		t.Run(test.path, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), "GET", test.path, nil))
			response := recorder.Result()
			defer func() { _ = response.Body.Close() }()
			if response.StatusCode != test.status {
				t.Fatalf("status = %d, want %d", response.StatusCode, test.status)
			}
			assertHeaders(t, response)
		})
	}
}

func TestTestsMount(t *testing.T) {
	assets := fstest.MapFS{"index.html": {Data: []byte("app")}, "_tests/index.html": {Data: []byte("shadow")}}
	tests := fstest.MapFS{
		"index.html": {Data: []byte("suite")},
		"tests.js":   {Data: []byte("//js")},
		".hidden":    {Data: []byte("h")},
	}
	cases := []struct {
		name    string
		handler http.Handler
		method  string
		path    string
		status  int
		body    string
	}{
		{"index", httpx.NewHandlerWithTests(assets, tests), "GET", "/_tests/", 200, "suite"},
		{"script", httpx.NewHandlerWithTests(assets, tests), "GET", "/_tests/tests.js", 200, "//js"},
		{"app unchanged", httpx.NewHandlerWithTests(assets, tests), "GET", "/", 200, "app"},
		{"hidden", httpx.NewHandlerWithTests(assets, tests), "GET", "/_tests/.hidden", 404, ""},
		{"escape", httpx.NewHandlerWithTests(assets, tests), "GET", "/_tests/../index.html", 301, ""},
		{"missing", httpx.NewHandlerWithTests(assets, tests), "GET", "/_tests/nope.js", 404, ""},
		{"redirect", httpx.NewHandlerWithTests(assets, tests), "GET", "/_tests", 307, ""},
		{"POST", httpx.NewHandlerWithTests(assets, tests), "POST", "/_tests/", 405, ""},
		{"no mount: index", httpx.NewHandlerWithTests(assets, nil), "GET", "/_tests/", 404, ""},
		{"no mount: bare", httpx.NewHandlerWithTests(assets, nil), "GET", "/_tests", 404, ""},
		{"no mount: file", httpx.NewHandlerWithTests(assets, nil), "GET", "/_tests/index.html", 404, ""},
		{"plain handler", httpx.NewHandler(assets), "GET", "/_tests/", 404, ""},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			test.handler.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), test.method, test.path, nil))
			response := recorder.Result()
			defer func() { _ = response.Body.Close() }()
			if response.StatusCode != test.status {
				t.Fatalf("status = %d, want %d", response.StatusCode, test.status)
			}
			assertHeaders(t, response)
			if test.body != "" && recorder.Body.String() != test.body {
				t.Fatalf("body = %q, want %q", recorder.Body.String(), test.body)
			}
		})
	}
}
