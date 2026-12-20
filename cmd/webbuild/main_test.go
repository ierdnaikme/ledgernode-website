package main

import (
	"context"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/log"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"github.com/evanw/esbuild/pkg/api"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	workingDir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	root, err := findRoot(workingDir)
	if err != nil {
		t.Fatal(err)
	}

	return root
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// fakeRoot makes a minimal repository tree that webbuild can build.
func fakeRoot(t *testing.T, mainSource string) string {
	t.Helper()
	root := t.TempDir()
	write(t, filepath.Join(root, "web", "src", "main.tsx"), mainSource)
	write(t, filepath.Join(root, "web", "src", "worker.ts"), "export {};\n")
	write(t, filepath.Join(root, "web", "index.html"), "<!doctype html>")
	write(t, filepath.Join(root, "web", "vendor", "sqlite-wasm", "dist", "index.mjs"), "export {};\n")
	write(t, filepath.Join(root, "web", "vendor", "sqlite-wasm", "dist", "sqlite3.wasm"), "wasm")

	return root
}

func TestBuildWritesOutputsAndCleansStaleFiles(t *testing.T) {
	root := fakeRoot(t, "export const x: number = 1;\nconsole.log(x);\n")
	out := filepath.Join(t.TempDir(), "dist")
	write(t, filepath.Join(out, "stale.js"), "old")
	write(t, filepath.Join(out, "old", "dir", "file"), "old")
	write(t, filepath.Join(out, keepName), "")

	if err := build(t.Context(), options{Root: root, OutDir: out}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"main.js", "worker.js", "index.html", "sqlite/index.mjs", "sqlite/sqlite3.wasm", keepName} {
		if _, err := os.Stat(filepath.Join(out, filepath.FromSlash(name))); err != nil {
			t.Errorf("missing %s: %v", name, err)
		}
	}
	for _, name := range []string{"stale.js", "old"} {
		if _, err := os.Stat(filepath.Join(out, name)); err == nil {
			t.Errorf("stale %s was not removed", name)
		}
	}
}

func TestBuildRejectsUnknownBareImport(t *testing.T) {
	root := fakeRoot(t, "import \"left-pad\";\n")
	err := build(t.Context(), options{Root: root, OutDir: filepath.Join(t.TempDir(), "dist")})
	if err == nil {
		t.Fatal("build accepted an unknown bare import")
	}
}

func TestBuildFailsOnWarning(t *testing.T) {
	// A duplicate case clause is an esbuild warning.
	root := fakeRoot(t, "switch (Date.now()) { case 1: break; case 1: break; }\n")
	err := build(t.Context(), options{Root: root, OutDir: filepath.Join(t.TempDir(), "dist")})
	if err == nil || !strings.Contains(err.Error(), "warning") {
		t.Fatalf("err = %v, want a warning failure", err)
	}
}

func TestSQLiteImportIsExternal(t *testing.T) {
	root := fakeRoot(t, "export {};\n")
	write(t, filepath.Join(root, "web", "src", "worker.ts"),
		"import init from \"@sqlite.org/sqlite-wasm\";\nvoid init;\n")
	out := filepath.Join(t.TempDir(), "dist")
	if err := build(t.Context(), options{Root: root, OutDir: out}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(out, "worker.js")) //nolint:gosec // test path
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"./sqlite/index.mjs"`) {
		t.Fatalf("worker.js does not import ./sqlite/index.mjs: %s", data)
	}
}

func TestFindRootRejectsOtherModules(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "go.mod"), "module example.com/other\n")
	if _, err := findRoot(dir); err == nil {
		t.Fatal("findRoot accepted a different module")
	}
}

var (
	scriptTag    = regexp.MustCompile(`(?is)<script\b([^>]*)>(.*?)</script\s*>`)
	scriptOpen   = regexp.MustCompile(`(?i)<script\b`)
	srcAttribute = regexp.MustCompile(`(?i)\ssrc\s*=`)
	styleTag     = regexp.MustCompile(`(?i)<style\b`)
	styleAttr    = regexp.MustCompile(`(?i)\sstyle\s*=`)
	eventAttr    = regexp.MustCompile(`(?i)\son[a-z]+\s*=`)
)

// inlineCodeProblems lists inline script, style and event-handler use in an HTML page, which the
// strict CSP would block.
func inlineCodeProblems(page string) []string {
	var problems []string
	scripts := scriptTag.FindAllStringSubmatch(page, -1)
	if len(scripts) != len(scriptOpen.FindAllString(page, -1)) {
		problems = append(problems, "unterminated <script>")
	}
	for _, match := range scripts {
		if !srcAttribute.MatchString(match[1]) {
			problems = append(problems, "<script> without src")
		}
		if strings.TrimSpace(match[2]) != "" {
			problems = append(problems, "<script> with inline content")
		}
	}
	if styleTag.MatchString(page) {
		problems = append(problems, "<style> element")
	}
	if styleAttr.MatchString(page) {
		problems = append(problems, "style attribute")
	}
	if eventAttr.MatchString(page) {
		problems = append(problems, "on* event attribute")
	}

	return problems
}

func TestInlineCodeCheckDetectsProblems(t *testing.T) {
	bad := map[string]string{
		"script without src": `<script type="module"></script>`,
		"inline content":     `<script src="/a.js">alert(1)</script>`,
		"inline script":      `<script>alert(1)</script>`,
		"style element":      `<style>p{}</style>`,
		"style attribute":    `<p style="color:red">x</p>`,
		"event attribute":    `<body onload="x()">`,
		"unterminated":       `<script src="/a.js">`,
		"uppercase":          `<SCRIPT>x</SCRIPT>`,
	}
	for name, page := range bad {
		if len(inlineCodeProblems(page)) == 0 {
			t.Errorf("%s: not detected", name)
		}
	}
	good := `<!doctype html><html lang="en"><head><link rel="stylesheet" href="/main.css"></head>` +
		`<body><div id="app"></div><script type="module" src="/main.js"></script></body></html>`
	if problems := inlineCodeProblems(good); len(problems) != 0 {
		t.Errorf("clean page flagged: %v", problems)
	}
}

func TestPagesHaveNoInlineCode(t *testing.T) {
	root := repoRoot(t)
	for _, name := range []string{"web/index.html", "web/dist/index.html"} {
		data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(name))) //nolint:gosec // repository path
		if os.IsNotExist(err) && name == "web/dist/index.html" {
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		for _, problem := range inlineCodeProblems(string(data)) {
			t.Errorf("%s: %s", name, problem)
		}
	}
}

func findChrome() string {
	for _, name := range []string{"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"} {
		if path, err := exec.LookPath(name); err == nil {
			return path
		}
	}
	const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
	if _, err := os.Stat(macChrome); err == nil {
		return macChrome
	}

	return ""
}

type problems struct {
	mutex sync.Mutex
	items []string
}

func (p *problems) add(format string, args ...any) {
	p.mutex.Lock()
	defer p.mutex.Unlock()
	p.items = append(p.items, fmt.Sprintf(format, args...))
}

func (p *problems) list() []string {
	p.mutex.Lock()
	defer p.mutex.Unlock()

	return append([]string(nil), p.items...)
}

// loadInChrome serves assets exactly as lnweb does, opens the page through the name localhost, waits
// until wait (a JavaScript expression) is true, and returns every console error, exception and
// error-level log entry (CSP violations included) Chrome reported.
func loadInChrome(t *testing.T, assets fs.FS, wait string) []string {
	t.Helper()
	chrome := findChrome()
	if chrome == "" {
		t.Skip("no Chrome found")
	}
	listener, err := httpx.ListenLoopback("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	// The app asks the API for the installation's state at boot. This static server stands in with
	// an unclaimed installation, so the page settles on its "Not set up yet" screen.
	mux := http.NewServeMux()
	mux.Handle("/", httpx.NewHandler(assets))
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"state":"unclaimed"}`))
	})
	server := &http.Server{
		Handler:           httpx.RequireLoopbackHost(mux),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() { _ = server.Serve(listener) }()
	defer func() { _ = server.Close() }()
	pageURL := fmt.Sprintf("http://localhost:%d/", listener.Addr().(*net.TCPAddr).Port)

	allocator, cancelAllocator := chromedp.NewExecAllocator(t.Context(),
		append(chromedp.DefaultExecAllocatorOptions[:], chromedp.ExecPath(chrome), chromedp.Headless)...)
	defer cancelAllocator()
	browser, cancelBrowser := chromedp.NewContext(allocator)
	defer cancelBrowser()

	var seen problems
	if err := chromedp.Listen(browser, func(event any) {
		switch e := event.(type) {
		case *runtime.EventConsoleAPICalled:
			if e.Type == runtime.ConsoleAPICalledTypeError {
				seen.add("console error")
			}
		case *runtime.EventExceptionThrown:
			seen.add("exception: %s", e.ExceptionDetails.Text)
		case *log.EventEntryAdded:
			if e.Entry.Level == log.EntryLevelError {
				seen.add("log error: %s (%s)", e.Entry.Text, e.Entry.URL)
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := chromedp.Run(browser, chromedp.Navigate("about:blank")); err != nil {
		t.Fatalf("start Chrome: %v", err)
	}
	ctx, cancel := context.WithTimeout(browser, 30*time.Second)
	defer cancel()
	if _, err := chromedp.Call(ctx, log.Enable, cdp.Empty{}); err != nil {
		t.Fatal(err)
	}
	if err := chromedp.Do(ctx, chromedp.Navigate(pageURL)); err != nil {
		t.Fatal(err)
	}
	// Chrome can briefly report a missing execution context right after navigation, so retry.
	for {
		_, err := chromedp.Run(ctx, chromedp.Poll[bool](wait))
		if err == nil {
			break
		}
		if ctx.Err() != nil {
			t.Fatalf("wait for %q: %v (problems so far: %v)", wait, err, seen.list())
		}
		time.Sleep(100 * time.Millisecond)
	}
	// Give late console messages a moment to arrive.
	time.Sleep(300 * time.Millisecond)

	return seen.list()
}

func TestBuiltPageRendersInChrome(t *testing.T) {
	if findChrome() == "" {
		t.Skip("no Chrome found")
	}
	out := filepath.Join(t.TempDir(), "dist")
	if err := build(t.Context(), options{Root: repoRoot(t), OutDir: out}); err != nil {
		t.Fatal(err)
	}
	found := loadInChrome(t, os.DirFS(out),
		`document.getElementById("not-set-up") !== null`)
	if len(found) != 0 {
		t.Errorf("browser reported problems: %v", found)
	}
}

// The detection above only counts if a CSP violation really shows up in it.
func TestChromeHarnessSeesCSPViolation(t *testing.T) {
	if findChrome() == "" {
		t.Skip("no Chrome found")
	}
	page := `<!doctype html><html lang="en"><body><div id="app">x</div>` +
		`<script>document.title = "inline"</script></body></html>`
	found := loadInChrome(t, fstest.MapFS{"index.html": {Data: []byte(page)}},
		`document.getElementById("app")?.textContent === "x"`)
	if len(found) == 0 {
		t.Fatal("an inline script under the production CSP produced no browser problem")
	}
	t.Logf("detected: %v", found)
}

func TestDiscoverTestsIsSortedAndScoped(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{
		"web/src/z.test.ts", "web/src/a/b.test.tsx", "web/src/a/plain.ts", "web/src/a/c.test.js",
		"prototype/p/q.test.ts", "web/vendor/v.test.ts", "elsewhere/x.test.ts",
	} {
		write(t, filepath.Join(root, filepath.FromSlash(name)), "export {};\n")
	}
	found, err := discoverTests(root)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, path := range found {
		relative, _ := filepath.Rel(root, path)
		got = append(got, filepath.ToSlash(relative))
	}
	want := []string{"web/src/a/b.test.tsx", "web/src/z.test.ts"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("found %v, want %v", got, want)
	}
	// web/src may not exist at all.
	if _, err := discoverTests(t.TempDir()); err != nil {
		t.Fatalf("empty tree: %v", err)
	}
}

func TestTestBuildBundlesTestsAndPage(t *testing.T) {
	root := fakeRoot(t, "export {};\n")
	write(t, filepath.Join(root, "web", "src", "test", "page.ts"),
		"export async function start() { (globalThis as any).started = true; }\n")
	write(t, filepath.Join(root, "web", "src", "test", "index.html"), "<!doctype html>suite")
	write(t, filepath.Join(root, "web", "src", "m.test.ts"), "(globalThis as any).marker = \"UNIQUE_TEST_MARKER\";\n")
	out := filepath.Join(t.TempDir(), "testdist")
	if err := build(t.Context(), options{Root: root, OutDir: out, Tests: true}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"tests.js", "tests.js.map", "worker.js", "index.html", "sqlite/index.mjs", "sqlite/sqlite3.wasm"} {
		if _, err := os.Stat(filepath.Join(out, filepath.FromSlash(name))); err != nil {
			t.Errorf("missing %s: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(out, "main.js")); err == nil {
		t.Error("the test build contains main.js")
	}
	page, _ := os.ReadFile(filepath.Join(out, "index.html")) //nolint:gosec // test path
	if string(page) != "<!doctype html>suite" {
		t.Errorf("index.html = %q, want the test page", page)
	}
	bundle, _ := os.ReadFile(filepath.Join(out, "tests.js")) //nolint:gosec // test path
	if !strings.Contains(string(bundle), "UNIQUE_TEST_MARKER") || !strings.Contains(string(bundle), "started") {
		t.Errorf("tests.js lacks the test file or the page: %s", bundle)
	}
}

// The test runner and the test files must never reach the production output.
func TestProductionBuildHasNoTestCode(t *testing.T) {
	out := filepath.Join(t.TempDir(), "dist")
	if err := build(t.Context(), options{Root: repoRoot(t), OutDir: out}); err != nil {
		t.Fatal(err)
	}
	err := filepath.WalkDir(out, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		if strings.Contains(entry.Name(), ".test.") || entry.Name() == "tests.js" {
			t.Errorf("test file in production output: %s", path)
		}
		data, err := os.ReadFile(path) //nolint:gosec // walking the build output
		if err != nil {
			return err
		}
		for _, marker := range []string{"__lnwebTestResults", ".test.ts", ".test.tsx", "src/test/"} {
			if strings.Contains(string(data), marker) {
				t.Errorf("%s contains %q", path, marker)
			}
		}

		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestBuildRefusesToEmptyTheRepository(t *testing.T) {
	root := fakeRoot(t, "export {};\n")
	for _, out := range []string{root, filepath.Dir(root), filepath.Join(root, "web", "..")} {
		if err := build(t.Context(), options{Root: root, OutDir: out}); err == nil {
			t.Errorf("build accepted OutDir %s", out)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "web", "src", "main.tsx")); err != nil {
		t.Fatalf("source was touched: %v", err)
	}
}

func TestSpecImportInTestBuildIsLimitedToVectors(t *testing.T) {
	root := fakeRoot(t, "export {};\n")
	write(t, filepath.Join(root, "web", "src", "test", "page.ts"), "export async function start() {}\n")
	write(t, filepath.Join(root, "web", "src", "test", "index.html"), "<!doctype html>")
	write(t, filepath.Join(root, "spec", "vectors", "v.json"), `{"answer": 42}`)
	write(t, filepath.Join(root, "spec", "other.json"), `{}`)
	write(t, filepath.Join(root, "web", "src", "a.test.ts"),
		"import v from \"../../spec/vectors/v.json\";\n(globalThis as any).answer = v.answer;\n")
	out := filepath.Join(t.TempDir(), "td")
	if err := build(t.Context(), options{Root: root, OutDir: out, Tests: true}); err != nil {
		t.Fatal(err)
	}
	bundle, err := os.ReadFile(filepath.Join(out, "tests.js")) //nolint:gosec // test output
	if err != nil || !strings.Contains(string(bundle), "42") {
		t.Fatalf("the vector is not in the test bundle: %v", err)
	}

	// Anything else in spec/ is refused even in a test build.
	write(t, filepath.Join(root, "web", "src", "a.test.ts"), "import v from \"../../spec/other.json\";\nconsole.log(v);\n")
	err = build(t.Context(), options{Root: root, OutDir: filepath.Join(t.TempDir(), "td"), Tests: true})
	if err == nil {
		t.Fatal("a test build accepted an import of spec/other.json")
	}
}

func TestProductionBuildRefusesSpecImport(t *testing.T) {
	root := fakeRoot(t, "import v from \"../../spec/vectors/v.json\";\nconsole.log(v);\n")
	write(t, filepath.Join(root, "spec", "vectors", "v.json"), `{"answer": 42}`)
	var stderr strings.Builder
	err := build(t.Context(), options{Root: root, OutDir: filepath.Join(t.TempDir(), "dist"), Stderr: &stderr})
	if err == nil {
		t.Fatal("a production build accepted an import from spec/")
	}
	// The plugin's message reaches esbuild's own log, not the returned error; check it through a
	// second build whose messages we can read.
	result := api.Build(api.BuildOptions{
		EntryPoints:   []string{filepath.Join(root, "web", "src", "main.tsx")},
		AbsWorkingDir: root,
		Bundle:        true,
		Write:         false,
		Plugins:       []api.Plugin{specFencePlugin(root, false)},
		LogLevel:      api.LogLevelSilent,
	})
	if len(result.Errors) != 1 || !strings.Contains(result.Errors[0].Text, "production builds must not bundle") {
		t.Fatalf("unexpected esbuild errors: %+v", result.Errors)
	}
}
