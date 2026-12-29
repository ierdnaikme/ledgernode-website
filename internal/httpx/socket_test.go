package httpx_test

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

// socketDir is short enough for a Unix socket path (104 bytes on macOS), which t.TempDir is not.
func socketDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "lnweb") //nolint:usetesting // see above
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	return dir
}

func TestListenSocket(t *testing.T) {
	path := filepath.Join(socketDir(t), "lnweb.sock")
	first, err := httpx.ListenSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o666 {
		t.Errorf("mode = %v, want every user who can enter the directory to connect", info.Mode().Perm())
	}
	if _, err := httpx.ListenSocket(path); err == nil || !strings.Contains(err.Error(), "in use") {
		t.Errorf("second listener = %v, want a refusal", err)
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Errorf("the closed listener left its socket: %v", err)
	}
}

func TestListenSocketReplacesOneAKilledServerLeft(t *testing.T) {
	path := filepath.Join(socketDir(t), "lnweb.sock")
	killed, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	killed.SetUnlinkOnClose(false)
	_ = killed.Close()
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("the stale socket is not there: %v", err)
	}
	listener, err := httpx.ListenSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	_ = listener.Close()
}

func TestListenSocketRefusals(t *testing.T) {
	dir := socketDir(t)
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{
		"":                            "clean absolute path",
		"lnweb.sock":                  "clean absolute path",
		dir + "/../x.sock":            "clean absolute path",
		file:                          "not a socket",
		dir + "/missing/lnweb.sock":   "listen",
		dir:                           "not a socket",
		filepath.Join(file, "x.sock"): "listen",
	} {
		if listener, err := httpx.ListenSocket(path); err == nil || !strings.Contains(err.Error(), want) {
			if listener != nil {
				_ = listener.Close()
			}
			t.Errorf("ListenSocket(%q) = %v, want %q", path, err, want)
		}
	}
	if content, err := os.ReadFile(file); err != nil || string(content) != "keep" { //nolint:gosec // Test path.
		t.Errorf("the file was touched: %q, %v", content, err)
	}
}

func TestRequireServeHost(t *testing.T) {
	const public = "ln-web.example.ts.net"
	var seen string
	handler := httpx.RequireServeHost(public, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		seen = request.Host
		writer.WriteHeader(http.StatusNoContent)
	}))
	for _, tc := range []struct {
		name, path, host string
		forwarded        []string
		login            string
		want             int
		wantHost         string
	}{
		{name: "serve", path: "/v1/status", host: "localhost", forwarded: []string{public}, login: "a@example.com", want: 204, wantHost: public},
		{name: "serve, tagged device", path: "/v1/status", host: "localhost", forwarded: []string{public}, want: 204, wantHost: public},
		{name: "with the port", path: "/", host: "localhost", forwarded: []string{public + ":443"}, want: 204, wantHost: public + ":443"},
		{name: "another case", path: "/", host: "localhost", forwarded: []string{"LN-Web.example.ts.net"}, want: 204, wantHost: "LN-Web.example.ts.net"},
		{name: "health probe", path: "/healthz", host: "localhost", want: 204, wantHost: "localhost"},
		{name: "health through serve", path: "/healthz", host: "localhost", forwarded: []string{public}, want: 421},
		{name: "health as localhost through serve", path: "/healthz", host: "localhost", forwarded: []string{"localhost"}, want: 421},
		{name: "health with a login", path: "/healthz", host: "localhost", login: "a@example.com", want: 421},
		{name: "a page without the header", path: "/", host: "localhost", want: 421},
		{name: "the public host without the header", path: "/", host: public, want: 421},
		{name: "another port", path: "/", host: "localhost", forwarded: []string{public + ":8443"}, want: 421},
		{name: "another name", path: "/", host: public, forwarded: []string{"evil.example"}, want: 421},
		{name: "two names", path: "/", host: "localhost", forwarded: []string{public, public}, want: 421},
		{name: "an empty name", path: "/", host: "localhost", forwarded: []string{""}, want: 421},
	} {
		t.Run(tc.name, func(t *testing.T) {
			seen = ""
			request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, tc.path, nil)
			request.Host = tc.host
			for _, value := range tc.forwarded {
				request.Header.Add("X-Forwarded-Host", value)
			}
			if tc.login != "" {
				request.Header.Set("Tailscale-User-Login", tc.login)
			}
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, request)
			if recorder.Code != tc.want || seen != tc.wantHost {
				t.Fatalf("status %d with Host %q, want %d with %q", recorder.Code, seen, tc.want, tc.wantHost)
			}
			if hsts := recorder.Header().Get("Strict-Transport-Security") != ""; hsts != (tc.want == 204 && tc.path != "/healthz") {
				t.Errorf("HSTS sent = %v", hsts)
			}
			if request.Host != tc.host {
				t.Errorf("the caller's request was changed to Host %q", request.Host)
			}
		})
	}
}
