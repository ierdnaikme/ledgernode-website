package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type syncBuffer struct {
	mutex  sync.Mutex
	buffer bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mutex.Lock()
	defer b.mutex.Unlock()

	return b.buffer.Write(p)
}

func (b *syncBuffer) String() string {
	b.mutex.Lock()
	defer b.mutex.Unlock()

	return b.buffer.String()
}

func TestServeRefusesNonLoopback(t *testing.T) {
	for _, address := range []string{"0.0.0.0:0", "100.101.102.103:0", ":0", "[::]:0", "example.com:0"} {
		t.Run(address, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code := run(context.Background(), []string{"serve", "--data-dir", t.TempDir(), "--listen", address}, &stdout, &stderr)
			if code != 1 || !strings.Contains(stderr.String(), "loopback") {
				t.Fatalf("code = %d, stderr = %q", code, stderr.String())
			}
			if stdout.Len() != 0 {
				t.Fatalf("stdout = %q", stdout.String())
			}
		})
	}
}

func TestUsage(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), nil, &stdout, &stderr); code != 2 {
		t.Fatalf("code = %d", code)
	}
	if code := run(context.Background(), []string{"bogus"}, &stdout, &stderr); code != 2 {
		t.Fatalf("code = %d", code)
	}
}

func TestServeAndHealthcheck(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stdout, stderr := &syncBuffer{}, &syncBuffer{}
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"serve", "--data-dir", t.TempDir(), "--listen", "127.0.0.1:0"}, stdout, stderr)
	}()

	var address string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if line, ok := firstLine(stdout.String(), "listening on "); ok {
			address = strings.TrimSpace(line)

			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if address == "" {
		t.Fatalf("server did not start: %s", stderr.String())
	}

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+address+"/healthz", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET /healthz = %d", response.StatusCode)
	}

	var out, errOut bytes.Buffer
	if code := run(ctx, []string{"healthcheck", "--url", "http://" + address + "/healthz"}, &out, &errOut); code != 0 {
		t.Fatalf("healthcheck = %d, %s", code, errOut.String())
	}
	if code := run(ctx, []string{"healthcheck", "--url", "http://127.0.0.1:1/healthz", "--timeout", "1s"}, &out, &errOut); code != 1 {
		t.Fatalf("unreachable healthcheck = %d", code)
	}
	errOut.Reset()
	if code := run(ctx, []string{"healthcheck", "--url", "https://example.com/healthz"}, &out, &errOut); code != 1 || !strings.Contains(errOut.String(), "loopback") {
		t.Fatalf("non-loopback healthcheck = %d, %s", code, errOut.String())
	}

	cancel()
	select {
	case code := <-done:
		if code != 0 {
			t.Fatalf("serve exit = %d, %s", code, stderr.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("serve did not stop")
	}
}

func startServe(t *testing.T, arguments ...string) (address string, stop func() int) {
	t.Helper()
	return startServeIn(t, t.TempDir(), arguments...)
}

func startServeIn(t *testing.T, dataDir string, arguments ...string) (address string, stop func() int) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	stdout, stderr := &syncBuffer{}, &syncBuffer{}
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, append([]string{"serve", "--data-dir", dataDir}, arguments...), stdout, stderr)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if line, ok := firstLine(stdout.String(), "listening on "); ok {
			address = strings.TrimSpace(line)

			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if address == "" {
		cancel()
		t.Fatalf("server did not start: %s", stderr.String())
	}

	return address, func() int {
		cancel()
		select {
		case code := <-done:
			return code
		case <-time.After(10 * time.Second):
			t.Fatal("serve did not stop")

			return -1
		}
	}
}

func get(t *testing.T, address, path, host string) (status int, header http.Header, body string) {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+address+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if host != "" {
		request.Host = host
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	data, _ := io.ReadAll(response.Body)

	return response.StatusCode, response.Header, string(data)
}

func TestServeAssetsDir(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("from disk"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".keep"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	address, stop := startServe(t, "--listen", "127.0.0.1:0", "--assets-dir", dir)

	status, header, body := get(t, address, "/", "")
	if status != http.StatusOK || body != "from disk" {
		t.Fatalf("GET / = %d %q", status, body)
	}
	if header.Get("Content-Security-Policy") == "" || header.Get("Cache-Control") != "no-store" {
		t.Errorf("headers missing: %v", header)
	}
	if status, _, _ := get(t, address, "/.keep", ""); status != http.StatusNotFound {
		t.Errorf("GET /.keep = %d", status)
	}
	if status, _, _ := get(t, address, "/", "evil.example"); status != http.StatusMisdirectedRequest {
		t.Errorf("foreign Host = %d, want 421", status)
	}
	if code := stop(); code != 0 {
		t.Fatalf("serve exit = %d", code)
	}
}

func TestServeAssetsDirRefusals(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name      string
		arguments []string
		want      string
	}{
		{"missing", []string{"--assets-dir", filepath.Join(dir, "nope")}, "no such file"},
		{"not a directory", []string{"--assets-dir", file}, "not a directory"},
		{"non-loopback", []string{"--listen", "0.0.0.0:0", "--assets-dir", dir}, "--assets-dir is accepted only with a loopback"},
		{"with public-host", []string{"--public-host", "mac.example.ts.net", "--assets-dir", dir}, "--assets-dir cannot be used with --public-host"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code := run(t.Context(), append([]string{"serve", "--data-dir", dir}, test.arguments...), &stdout, &stderr)
			if code != 1 || !strings.Contains(stderr.String(), test.want) || stdout.Len() != 0 {
				t.Fatalf("code = %d, stdout = %q, stderr = %q", code, stdout.String(), stderr.String())
			}
		})
	}
}

// esbuild is a build-time tool: it must never be linked into the server.
func TestServerDoesNotDependOnEsbuild(t *testing.T) {
	output, err := exec.CommandContext(t.Context(), "go", "list", "-deps", ".").Output()
	if err != nil {
		t.Fatalf("go list -deps: %v", err)
	}
	for dependency := range strings.SplitSeq(strings.TrimSpace(string(output)), "\n") {
		if strings.HasPrefix(dependency, "github.com/evanw/esbuild") {
			t.Errorf("cmd/lnweb depends on %s", dependency)
		}
	}
}

// The server reads nothing inside the ciphertext (steps 1 to 5 only), and no development tool is
// linked into it: not mirrorschema or proposal (content validation), not fileblob (it opens file
// bodies, which the server never does), not the fixed-seal test helpers, not the vector generator and not the phone simulator. golang.org/x/text is there for
// internal/proposal alone (W19), so it must not appear either.
func TestServerLinksNoContentReaderOrDevTool(t *testing.T) {
	for _, dependency := range serverDependencies(t) {
		for _, banned := range []string{
			"/internal/mirrorschema", "/internal/proposal", "/internal/fileblob", "/internal/mirrorenv/fixedseal", "/internal/inboxenv/fixedseal",
			"/internal/cmd/", "/internal/cmd/phonesim", "/internal/cmd/vectorgen", "/internal/phonesim", "/internal/ledgerfixture",
		} {
			if strings.Contains(dependency, "ln-web"+banned) {
				t.Errorf("cmd/lnweb depends on %s", dependency)
			}
		}
		if strings.HasPrefix(dependency, "golang.org/x/text") {
			t.Errorf("cmd/lnweb depends on %s", dependency)
		}
	}
}

// The server verifies inbox items with internal/inboxenv (steps 1 to 5): the inbox routes import
// it, and the Dockerfile copies it.
func TestServerLinksTheInboxEnvelope(t *testing.T) {
	for _, dependency := range serverDependencies(t) {
		if strings.HasSuffix(dependency, "/internal/inboxenv") {
			return
		}
	}
	t.Error("cmd/lnweb does not depend on internal/inboxenv")
}

func serverDependencies(t *testing.T) []string {
	t.Helper()
	output, err := exec.CommandContext(t.Context(), "go", "list", "-deps", ".").Output()
	if err != nil {
		t.Fatalf("go list -deps: %v", err)
	}

	return strings.Split(strings.TrimSpace(string(output)), "\n")
}

func TestServeTestAssetsDir(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("suite"), 0o600); err != nil {
		t.Fatal(err)
	}
	address, stop := startServe(t, "--listen", "127.0.0.1:0", "--test-assets-dir", dir)

	status, header, body := get(t, address, "/_tests/", "")
	if status != http.StatusOK || body != "suite" {
		t.Fatalf("GET /_tests/ = %d %q", status, body)
	}
	if header.Get("Content-Security-Policy") == "" || header.Get("Cache-Control") != "no-store" {
		t.Errorf("headers missing: %v", header)
	}
	if status, _, _ := get(t, address, "/_tests/", "evil.example"); status != http.StatusMisdirectedRequest {
		t.Errorf("foreign Host = %d, want 421", status)
	}
	if code := stop(); code != 0 {
		t.Fatalf("serve exit = %d", code)
	}
}

func TestServeWithoutTestAssetsDirHasNoTests(t *testing.T) {
	address, stop := startServe(t, "--listen", "127.0.0.1:0")
	for _, path := range []string{"/_tests/", "/_tests", "/_tests/tests.js"} {
		if status, _, _ := get(t, address, path, ""); status != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", path, status)
		}
	}
	if code := stop(); code != 0 {
		t.Fatalf("serve exit = %d", code)
	}
}

func TestServeTestAssetsDirRefusals(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name      string
		arguments []string
		want      string
	}{
		{"missing", []string{"--test-assets-dir", filepath.Join(dir, "nope")}, "no such file"},
		{"not a directory", []string{"--test-assets-dir", file}, "not a directory"},
		{"non-loopback", []string{"--listen", "0.0.0.0:0", "--test-assets-dir", dir}, "--test-assets-dir is accepted only with a loopback"},
		{"tailnet address", []string{"--listen", "100.64.0.1:0", "--test-assets-dir", dir}, "--test-assets-dir is accepted only with a loopback"},
		{"empty host", []string{"--listen", ":0", "--test-assets-dir", dir}, "--test-assets-dir is accepted only with a loopback"},
		{"with public-host", []string{"--public-host", "mac.example.ts.net", "--test-assets-dir", dir}, "--test-assets-dir cannot be used with --public-host"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code := run(t.Context(), append([]string{"serve", "--data-dir", dir}, test.arguments...), &stdout, &stderr)
			if code != 1 || !strings.Contains(stderr.String(), test.want) || stdout.Len() != 0 {
				t.Fatalf("code = %d, stdout = %q, stderr = %q", code, stdout.String(), stderr.String())
			}
		})
	}
}

// firstLine returns the rest of the first complete line when it starts with prefix.
func firstLine(output, prefix string) (string, bool) {
	line, _, complete := strings.Cut(output, "\n")
	rest, ok := strings.CutPrefix(line, prefix)

	return rest, complete && ok
}

func TestServePublicHost(t *testing.T) {
	const name = "mac.example.ts.net"
	var stdout, stderr syncBuffer
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"serve", "--data-dir", t.TempDir(), "--listen", "127.0.0.1:0", "--public-host", name}, &stdout, &stderr)
	}()
	var address string
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline) && address == ""; time.Sleep(10 * time.Millisecond) {
		if line, ok := firstLine(stdout.String(), "listening on "); ok {
			address = strings.TrimSpace(line)
		}
	}
	if address == "" {
		cancel()
		t.Fatalf("server did not start: %s", stderr.String())
	}
	// serve prints the setup address after the listening line, so it may not be there yet.
	want := "setup address: https://" + name + "/#setup="
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline) && !strings.Contains(stdout.String(), want); time.Sleep(10 * time.Millisecond) {
	}
	if !strings.Contains(stdout.String(), want) {
		t.Errorf("stdout = %q, want an https setup address for %s", stdout.String(), name)
	}
	if status, _, _ := get(t, address, "/", name); status != http.StatusOK {
		t.Errorf("public Host = %d, want 200", status)
	}
	if status, _, _ := get(t, address, "/", name+":8443"); status != http.StatusMisdirectedRequest {
		t.Errorf("public Host on :8443 = %d, want 421", status)
	}
	if status, _, _ := get(t, address, "/", "evil.example"); status != http.StatusMisdirectedRequest {
		t.Errorf("foreign Host = %d, want 421", status)
	}
	if status, _, _ := get(t, address, "/healthz", ""); status != http.StatusOK {
		t.Errorf("loopback healthz = %d, want 200", status)
	}
	cancel()
	if code := <-done; code != 0 {
		t.Fatalf("serve exit = %d", code)
	}
}

func TestServeRefusesBadPublicHost(t *testing.T) {
	for _, value := range []string{"", "https://mac.ts.net", "mac.ts.net:443", "mac.ts.net/x", "127.0.0.1", "localhost", "100.64.0.1", "mac.ts.net."} {
		t.Run(value, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code := run(t.Context(), []string{"serve", "--data-dir", t.TempDir(), "--listen", "127.0.0.1:0", "--public-host", value}, &stdout, &stderr)
			if code != 1 || !strings.Contains(stderr.String(), "invalid --public-host") || stdout.Len() != 0 {
				t.Fatalf("code = %d, stdout = %q, stderr = %q", code, stdout.String(), stderr.String())
			}
		})
	}
}
