// Package webtest runs the in-browser test suite (web/src/**/*.test.ts) in headless Chrome.
package webtest

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"

	"github.com/ierdnaikme/ledgernode-website/internal/chrometest"
	"github.com/ierdnaikme/ledgernode-website/internal/fileblob"
	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

const (
	modulePath    = "github.com/ierdnaikme/ledgernode-website"
	suiteTimeout  = 120 * time.Second
	listenTimeout = 15 * time.Second
)

type results struct {
	Done   bool `json:"done"`
	Total  int  `json:"total"`
	Passed int  `json:"passed"`
	Failed []struct {
		Name    string `json:"name"`
		Message string `json:"message"`
	} `json:"failed"`
	Durations []duration `json:"durations"`
}

type duration struct {
	Name string  `json:"name"`
	Ms   float64 `json:"ms"`
}

func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		data, err := os.ReadFile(filepath.Join(dir, "go.mod")) //nolint:gosec // path from the working directory
		if err == nil && bytes.Contains(data, []byte("module "+modulePath+"\n")) {
			return dir
		}
		if parent := filepath.Dir(dir); parent != dir {
			dir = parent

			continue
		}
		t.Fatalf("no go.mod for %s above the working directory", modulePath)
	}
}

func goRun(t *testing.T, root string, arguments ...string) {
	t.Helper()
	if err := goCommand(root, arguments...); err != nil {
		t.Fatal(err)
	}
}

// goCommand runs the go tool in root, for set-up that outlives a single test.
func goCommand(root string, arguments ...string) error {
	command := exec.Command("go", arguments...) //nolint:gosec,noctx // fixed go tool invocation
	command.Dir = root
	if output, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("go %s: %w\n%s", strings.Join(arguments, " "), err, output)
	}

	return nil
}

// directClient sends every request straight to lnweb, whatever host it names: the phone side of a
// test talks to the server, not through the proxy that records the browser.
func directClient(port string) *http.Client {
	return &http.Client{Transport: directTransport{port: port}, Timeout: 30 * time.Second}
}

// startServer builds the test bundle and lnweb into a temp dir and starts lnweb on a free
// loopback port. It returns the port and stops the server when the test ends.
func startServer(t *testing.T, root string) string {
	t.Helper()
	temp := t.TempDir()
	testDist := filepath.Join(temp, "testdist")
	binary := filepath.Join(temp, "lnweb")
	goRun(t, root, "run", "./cmd/webbuild", "--tests", "--out", testDist)
	goRun(t, root, "build", "-o", binary, "./cmd/lnweb")

	return runLnweb(t, binary, "--test-assets-dir", testDist)
}

// runLnweb starts the built binary on a free loopback port with extra serve arguments and returns
// the port. It stops the server when the test ends.
func runLnweb(t *testing.T, binary string, serveArguments ...string) string {
	t.Helper()

	return runLnwebServer(t, binary, serveArguments...).port
}

// lnwebServer is a running lnweb: its port, and the setup token it printed at start (an unclaimed
// installation prints one).
type lnwebServer struct {
	port       string
	setupToken string
	// dataDir holds lnweb.db, for tests that check what the server stored.
	dataDir string
}

// runLnwebServer is runLnweb, also reading the setup address line that follows "listening on".
func runLnwebServer(t *testing.T, binary string, serveArguments ...string) lnwebServer {
	t.Helper()
	server, stop, err := startLnweb(binary, t.TempDir(), serveArguments...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)

	return server
}

// startLnweb starts lnweb serve on a free loopback port with its own data directory, and waits for
// the "listening on" and "setup address" lines. stop kills it.
func startLnweb(binary, dataDir string, serveArguments ...string) (lnwebServer, func(), error) {
	arguments := append([]string{"serve", "--data-dir", dataDir, "--listen", "127.0.0.1:0"}, serveArguments...)
	command := exec.Command(binary, arguments...) //nolint:gosec,noctx // binary built by the test
	var stderr bytes.Buffer
	command.Stderr = &stderr
	stdout, err := command.StdoutPipe()
	if err != nil {
		return lnwebServer{}, nil, err
	}
	if err := command.Start(); err != nil {
		return lnwebServer{}, nil, err
	}
	stop := func() {
		_ = command.Process.Kill()
		_ = command.Wait()
	}
	type started struct{ address, setup string }
	lines := make(chan started, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		var address string
		for scanner.Scan() {
			line := scanner.Text()
			if value, ok := strings.CutPrefix(line, "listening on "); ok {
				address = value

				continue
			}
			if value, ok := strings.CutPrefix(line, "setup address: "); ok && address != "" {
				_, token, _ := strings.Cut(value, "#setup=")
				lines <- started{address, token}

				break
			}
		}
		// Keep draining, so lnweb never blocks on a full pipe (a wipe prints another line).
		for scanner.Scan() {
		}
		close(lines)
	}()
	select {
	case got, ok := <-lines:
		if !ok {
			stop()

			return lnwebServer{}, nil, fmt.Errorf("lnweb exited before listening: %s", stderr.String())
		}

		return lnwebServer{port: lastPort(got.address), setupToken: got.setup, dataDir: dataDir}, stop, nil
	case <-time.After(listenTimeout):
		stop()

		return lnwebServer{}, nil, fmt.Errorf("lnweb did not report its address: %s", stderr.String())
	}
}

func lastPort(address string) string {
	return address[strings.LastIndex(address, ":")+1:]
}

// requestLog records every request that reaches lnweb, and the Content-Type of each response. It
// sits in a reverse proxy between Chrome and lnweb because Chrome does not report a worker's own
// requests (the SQLite module and wasm) to the page's devtools session.
type requestLog struct {
	// window counts the API requests the proxy passes, with the phone's (countedTransport).
	window  rateWindow
	mutex   sync.Mutex
	paths   []string
	methods []string
	types   map[string]string
	// every request as text: method, URL, headers and body, for leak checks.
	dumps []string
	// intercept, when set, may answer a request instead of lnweb (it returns true when it did).
	intercept func(w http.ResponseWriter, r *http.Request) bool
}

// setIntercept installs (or, with nil, removes) a handler that may answer requests itself, to hold a
// response back or serve something else than lnweb would.
func (l *requestLog) setIntercept(f func(w http.ResponseWriter, r *http.Request) bool) {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	l.intercept = f
}

// sawText reports every recorded request whose method, URL, headers or body contains secret.
func (l *requestLog) sawText(secret string) []string {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	var found []string
	for _, dump := range l.dumps {
		if strings.Contains(dump, secret) {
			found = append(found, strings.SplitN(dump, "\n", 2)[0])
		}
	}

	return found
}

// saw reports whether a request with this method and path was recorded.
func (l *requestLog) saw(method, path string) bool {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	for i := range l.paths {
		if l.paths[i] == path && l.methods[i] == method {
			return true
		}
	}

	return false
}

// proxy starts a loopback reverse proxy to the lnweb port and returns the proxy's port.
func (l *requestLog) proxy(t *testing.T, port string) string {
	t.Helper()
	proxyPort, closeProxy, err := l.startProxy(port)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(closeProxy)

	return proxyPort
}

// startProxy is proxy for set-up that outlives a single test: the caller closes it.
func (l *requestLog) startProxy(port string) (string, func(), error) {
	l.types = map[string]string{}
	target := &url.URL{Scheme: "http", Host: "127.0.0.1:" + port}
	handler := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target)
			r.Out.Host = r.In.Host // lnweb only answers loopback Host names
			l.mutex.Lock()
			defer l.mutex.Unlock()
			l.paths = append(l.paths, r.In.URL.Path)
			l.methods = append(l.methods, r.In.Method)
		},
		ModifyResponse: func(response *http.Response) error {
			l.mutex.Lock()
			defer l.mutex.Unlock()
			l.types[response.Request.URL.Path] = response.Header.Get("Content-Type")

			return nil
		},
	}
	recording := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		r.Body = io.NopCloser(bytes.NewReader(body))
		var dump strings.Builder
		fmt.Fprintf(&dump, "%s %s\n", r.Method, r.URL.String())
		for name, values := range r.Header {
			fmt.Fprintf(&dump, "%s: %s\n", name, strings.Join(values, ", "))
		}
		dump.Write(body)
		l.window.note(r.URL.Path)
		l.mutex.Lock()
		l.dumps = append(l.dumps, dump.String())
		intercept := l.intercept
		l.mutex.Unlock()
		if intercept != nil && intercept(w, r) {
			l.mutex.Lock()
			l.paths = append(l.paths, r.URL.Path)
			l.methods = append(l.methods, r.Method)
			l.mutex.Unlock()

			return
		}
		handler.ServeHTTP(w, r)
	})
	listener, err := httpx.ListenLoopback("127.0.0.1:0")
	if err != nil {
		return "", nil, err
	}
	server := &http.Server{Handler: recording, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = server.Serve(listener) }()

	return lastPort(listener.Addr().String()), func() { _ = server.Close() }, nil
}

// allowedPaths are the only files the test page may fetch.
var allowedPaths = map[string]bool{
	"/_tests/": true, "/_tests/tests.js": true, "/_tests/tests.js.map": true,
	"/_tests/worker.js": true, "/_tests/worker.js.map": true,
	"/_tests/sqlite/index.mjs": true, "/_tests/sqlite/sqlite3.wasm": true,
}

func (l *requestLog) check(t *testing.T) {
	t.Helper()
	l.mutex.Lock()
	defer l.mutex.Unlock()
	seen := map[string]bool{}
	for _, path := range l.paths {
		if allowedPaths[path] {
			seen[path] = true
		} else {
			t.Errorf("unexpected request: %s", path)
		}
	}
	for _, path := range []string{"/_tests/", "/_tests/tests.js", "/_tests/worker.js", "/_tests/sqlite/index.mjs", "/_tests/sqlite/sqlite3.wasm"} {
		if !seen[path] {
			t.Errorf("expected a request for %s; saw %v", path, l.paths)
		}
	}
	if got := l.types["/_tests/sqlite/sqlite3.wasm"]; got != "application/wasm" {
		t.Errorf("sqlite3.wasm served as %q, want application/wasm", got)
	}
}

func TestBrowserSuite(t *testing.T) {
	chrome := chrometest.Find()
	if chrome == "" {
		t.Skip("no Chrome found")
	}
	root := repoRoot(t)
	var requests requestLog
	port := requests.proxy(t, startServer(t, root))

	allocator, cancelAllocator := chromedp.NewExecAllocator(t.Context(),
		append(chromedp.DefaultExecAllocatorOptions[:], chromedp.ExecPath(chrome), chromedp.Headless)...)
	defer cancelAllocator()
	browser, cancelBrowser := chromedp.NewContext(allocator)
	defer cancelBrowser()

	var seen chrometest.Problems
	if err := seen.Watch(browser); err != nil {
		t.Fatal(err)
	}

	if _, err := chromedp.Run(browser, chromedp.Navigate("about:blank")); err != nil {
		t.Fatalf("start Chrome: %v", err)
	}
	ctx, cancel := context.WithTimeout(browser, suiteTimeout)
	defer cancel()
	if err := chrometest.EnableLog(ctx); err != nil {
		t.Fatal(err)
	}
	// Run the suite far from UTC (UTC-10, no daylight saving), so date code that slips into local
	// time shows up as a day shifted back instead of passing on a machine near UTC.
	if _, err := chromedp.Call(ctx, emulation.SetTimezoneOverride, emulation.SetTimezoneOverrideParams{
		TimezoneID: "Pacific/Honolulu",
	}); err != nil {
		t.Fatalf("set timezone: %v", err)
	}

	if err := chromedp.Do(ctx, chromedp.Navigate(fmt.Sprintf("http://localhost:%s/_tests/", port))); err != nil {
		t.Fatal(err)
	}
	// Chrome can briefly report a missing execution context right after navigation, so retry.
	for {
		_, err := chromedp.Run(ctx, chromedp.Poll[bool]("globalThis.__lnwebTestResults?.done === true"))
		if err == nil {
			break
		}
		if ctx.Err() != nil {
			t.Fatalf("the suite did not finish within %s: %v (browser problems: %v)", suiteTimeout, err, seen.List())
		}
		time.Sleep(100 * time.Millisecond)
	}
	raw, err := chromedp.Run(ctx, chromedp.Evaluate[string]("JSON.stringify(globalThis.__lnwebTestResults)"))
	if err != nil {
		t.Fatal(err)
	}
	var got results
	if err := json.Unmarshal([]byte(raw), &got); err != nil {
		t.Fatalf("bad results %q: %v", raw, err)
	}
	// Give late console messages a moment to arrive.
	time.Sleep(300 * time.Millisecond)

	if info, err := chromedp.Run(ctx, chromedp.Evaluate[string]("JSON.stringify(globalThis.__lnwebDbInit ?? null)")); err == nil {
		t.Logf("sqlite worker init: %s", info)
	}
	if sample, err := chromedp.Run(ctx, chromedp.Evaluate[string]("JSON.stringify(globalThis.__lnwebFileSample ?? null)")); err != nil {
		t.Errorf("read the file sample: %v", err)
	} else {
		openBrowserFileSample(t, sample)
	}
	zone, err := chromedp.Run(ctx, chromedp.Evaluate[string]("Intl.DateTimeFormat().resolvedOptions().timeZone"))
	if err != nil || zone != "Pacific/Honolulu" {
		t.Errorf("the suite ran in timezone %q (err %v), want Pacific/Honolulu", zone, err)
	}
	requests.check(t)
	t.Logf("browser suite: %d tests, %d passed, %d failed", got.Total, got.Passed, len(got.Failed))
	// The slowest tests, so every CI run shows the headroom under the runner's 10 s test timeout.
	slowest := slices.Clone(got.Durations)
	slices.SortStableFunc(slowest, func(a, b duration) int {
		return cmp.Compare(b.Ms, a.Ms)
	})
	for i, d := range slowest {
		if i == 10 {
			break
		}
		t.Logf("slowest test %2d: %6.0f ms  %s", i+1, d.Ms, d.Name)
	}
	if got.Total == 0 {
		t.Error("the browser suite ran no tests")
	}
	for _, failure := range got.Failed {
		t.Errorf("browser test failed: %s: %s", failure.Name, failure.Message)
	}
	for _, problem := range seen.List() {
		t.Errorf("browser reported: %s", problem)
	}
}

const loadTimeout = 60 * time.Second

// startAppServerInfo builds the PRODUCTION bundle and lnweb into a temp dir and serves the bundle
// with --assets-dir behind a logging proxy. It returns the proxy's port and lnweb itself (its own
// port and the setup token it printed), for tests that drive the phone side directly.
func startAppServerInfo(t *testing.T, root string, requests *requestLog) (string, lnwebServer) {
	t.Helper()
	temp := t.TempDir()
	dist := filepath.Join(temp, "dist")
	binary := filepath.Join(temp, "lnweb")
	goRun(t, root, "run", "./cmd/webbuild", "--out", dist)
	goRun(t, root, "build", "-o", binary, "./cmd/lnweb")
	server := runLnwebServer(t, binary, "--assets-dir", dist)

	return requests.proxy(t, server.port), server
}

// appRun drives the production app in headless Chrome: a fresh browser (openBrowserAt), or the
// shared paired session (shared in paired_test.go) that the sync and view tests use.
type appRun struct {
	ctx      context.Context
	seen     *chrometest.Problems
	requests *requestLog
}

// openBrowserAt starts a fresh headless Chrome (its own profile, so its own storage) on the app
// served at port, and returns it with the page open. Several browsers may share one server.
func openBrowserAt(t *testing.T, port string, requests *requestLog) *appRun {
	t.Helper()

	return openBrowserAtPath(t, port, "/", requests)
}

// openBrowserAtPath is openBrowserAt on a given path, which may carry a fragment.
func openBrowserAtPath(t *testing.T, port, path string, requests *requestLog) *appRun {
	t.Helper()
	chrome := chrometest.Find()
	if chrome == "" {
		t.Skip("no Chrome found")
	}
	allocator, cancelAllocator := chromedp.NewExecAllocator(t.Context(),
		append(chromedp.DefaultExecAllocatorOptions[:], chromedp.ExecPath(chrome), chromedp.Headless)...)
	t.Cleanup(cancelAllocator)
	browser, cancelBrowser := chromedp.NewContext(allocator)
	t.Cleanup(cancelBrowser)
	run := &appRun{seen: &chrometest.Problems{}, requests: requests}
	if err := run.seen.Watch(browser); err != nil {
		t.Fatal(err)
	}
	if _, err := chromedp.Run(browser, chromedp.Navigate("about:blank")); err != nil {
		t.Fatalf("start Chrome: %v", err)
	}
	ctx, cancel := context.WithTimeout(browser, loadTimeout)
	t.Cleanup(cancel)
	run.ctx = ctx
	if err := chrometest.EnableLog(ctx); err != nil {
		t.Fatal(err)
	}
	if err := chromedp.Do(ctx, chromedp.Navigate(fmt.Sprintf("http://localhost:%s%s", port, path))); err != nil {
		t.Fatal(err)
	}

	return run
}

func (r *appRun) text(t *testing.T, id string) string {
	t.Helper()
	value, err := chromedp.Run(r.ctx, chromedp.Text(chromedp.ID(id)))
	if err != nil {
		t.Fatalf("read %s: %v", id, err)
	}

	return value
}

// waitFor polls a JavaScript expression until it is true. Right after a navigation or reload,
// Chrome can briefly report that the page's execution context does not exist yet; that is retried.
func (r *appRun) waitFor(t *testing.T, expression string) {
	t.Helper()
	for {
		_, err := chromedp.Run(r.ctx, chromedp.Poll[bool](expression))
		if err == nil {
			return
		}
		if !strings.Contains(err.Error(), "Cannot find context") || r.ctx.Err() != nil {
			t.Fatalf("wait for %q: %v (browser problems: %v)", expression, err, r.seen.List())
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// apiStatusLine is Chrome's log line for an API answer with an error status. Those answers are part
// of the protocol (no_snapshot before the first publish, pairing_expired, and so on), and the tests
// check the behaviour that follows them, so they are not problems; a failed asset still is.
var apiStatusLine = regexp.MustCompile(`^log error: Failed to load resource: the server responded with a status of \d+ .*\(http://localhost:\d+/v1/`)

func (r *appRun) noProblems(t *testing.T) {
	t.Helper()
	time.Sleep(300 * time.Millisecond) // late console messages
	for _, problem := range r.seen.List() {
		if apiStatusLine.MatchString(problem) {
			continue
		}
		t.Errorf("browser reported: %s", problem)
	}
}

// openBrowserFileSample opens, with the Go reference, the file body that web/src/files/body.test.ts
// sealed in Chrome with WebCrypto's own random key and nonce (Phase 3 plan, M32).
func openBrowserFileSample(t *testing.T, raw string) {
	t.Helper()
	var sample struct {
		ItemID         string `json:"item_id"`
		InstallationID string `json:"installation_id"`
		Proposal       string `json:"proposal"`
		Body           string `json:"body"`
		Plaintext      string `json:"plaintext"`
	}
	if err := json.Unmarshal([]byte(raw), &sample); err != nil || sample.Body == "" {
		t.Errorf("no file sample from the browser suite: %q, %v", raw, err)

		return
	}
	body, errBody := base64.RawURLEncoding.DecodeString(sample.Body)
	plaintext, errPlaintext := base64.RawURLEncoding.DecodeString(sample.Plaintext)
	if errBody != nil || errPlaintext != nil {
		t.Errorf("the file sample is not base64url: %v, %v", errBody, errPlaintext)

		return
	}
	decoded, err := proposal.DecodeProposal([]byte(sample.Proposal))
	if err != nil || decoded.File == nil {
		t.Errorf("the browser's file proposal does not decode in Go: %v", err)

		return
	}
	got, err := fileblob.Open(body, true, decoded.File.Params(), sample.ItemID, sample.InstallationID)
	if err != nil || !bytes.Equal(got, plaintext) {
		t.Errorf("a body sealed in Chrome does not open in Go: %v", err)
	}
}

// rateWindow mirrors lnweb's fixed-window rate limit (internal/ratelimit) for the shared session.
// Its browser (through the proxy) and its phone (directly) both come from 127.0.0.1, so they share
// one budget of httpx.DefaultPerMinute requests a minute (phase 2 findings, Trap 13); a test that
// starts with too little of it left meets 429. It counts every /v1/ request, a little more than the
// default class holds, so it errs on the safe side.
type rateWindow struct {
	mutex   sync.Mutex
	started time.Time
	count   int
}

// note counts one request, opening a new window when the last one has passed, as lnweb does.
func (w *rateWindow) note(path string) {
	if !strings.HasPrefix(path, "/v1/") {
		return
	}
	w.mutex.Lock()
	defer w.mutex.Unlock()
	now := time.Now()
	if w.started.IsZero() || now.Sub(w.started) >= time.Minute {
		w.started, w.count = now, 0
	}
	w.count++
}

// makeRoom waits, before a test, until the window has room for one test's requests: when more
// than spent have been made in it, until it has passed (with a second's margin), so that the
// test's first request opens a new window in lnweb as well.
func (w *rateWindow) makeRoom(t *testing.T, spent int) {
	t.Helper()
	w.mutex.Lock()
	count, started := w.count, w.started
	w.mutex.Unlock()
	if count <= spent {
		return
	}
	if wait := time.Until(started.Add(time.Minute + time.Second)); wait > 0 {
		t.Logf("%d API requests in this rate-limit window; waiting %s for the next", count, wait.Round(time.Second))
		time.Sleep(wait)
	}
}

// countedTransport notes each request in a rate window before sending it.
type countedTransport struct {
	next   http.RoundTripper
	window *rateWindow
}

func (c countedTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	c.window.note(request.URL.Path)

	return c.next.RoundTrip(request)
}
