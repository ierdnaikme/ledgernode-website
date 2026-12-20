package main

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/log"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/webauthn"
	"github.com/chromedp/chromedp"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

func TestProbeHandlerPolicyAndMethods(t *testing.T) {
	server := httptest.NewServer(newHandler())
	defer server.Close()
	for _, method := range []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"} {
		for _, path := range []string{"/", "/probe.js", "/probe.css", "/missing"} {
			request, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			_ = response.Body.Close()
			if got := response.Header.Get("Content-Security-Policy"); got != probePolicy {
				t.Errorf("%s %s CSP = %q", method, path, got)
			}
			if got := response.Header.Get("Cache-Control"); got != "no-store" {
				t.Errorf("%s %s Cache-Control = %q", method, path, got)
			}
			readable := method == "GET" || method == "HEAD"
			switch {
			case !readable && response.StatusCode != http.StatusMethodNotAllowed:
				t.Errorf("%s %s = %d, want 405", method, path, response.StatusCode)
			case readable && path != "/missing" && response.StatusCode != http.StatusOK:
				t.Errorf("%s %s = %d, want 200", method, path, response.StatusCode)
			}
		}
	}
}

func TestProbePolicyDiffersFromProduction(t *testing.T) {
	if probePolicy == httpx.ContentSecurityPolicy || strings.Contains(probePolicy, "wasm-unsafe-eval") {
		t.Fatal("probe policy must not allow wasm")
	}
}

func TestServeRefusesNonLoopback(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), []string{"serve", "--listen", "0.0.0.0:0"}, &stdout, &stderr); code != 1 {
		t.Fatalf("code = %d", code)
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

func TestProbeInChromeWithVirtualAuthenticator(t *testing.T) {
	chrome := findChrome()
	if chrome == "" {
		t.Skip("no Chrome found")
	}
	listener, err := httpx.ListenLoopback("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: newHandler(), ReadHeaderTimeout: 5 * time.Second}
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
	ctx, cancel := context.WithTimeout(browser, 60*time.Second)
	defer cancel()

	if _, err := chromedp.Call(ctx, webauthn.Enable, webauthn.EnableParams{}); err != nil {
		t.Fatal(err)
	}
	if _, err := chromedp.Call(ctx, webauthn.AddVirtualAuthenticator, webauthn.AddVirtualAuthenticatorParams{
		Options: &webauthn.VirtualAuthenticatorOptions{
			Protocol:                    webauthn.AuthenticatorProtocolCtap2,
			Ctap2version:                webauthn.Ctap2versionCtap21,
			Transport:                   webauthn.AuthenticatorTransportInternal,
			HasResidentKey:              true,
			HasUserVerification:         true,
			HasPrf:                      true,
			AutomaticPresenceSimulation: true,
			IsUserVerified:              true,
		},
	}); err != nil {
		t.Fatal(err)
	}

	if err := chromedp.Do(ctx, chromedp.Navigate(pageURL), chromedp.WaitEnabled(chromedp.ID("create"))); err != nil {
		t.Fatal(err)
	}
	click := func(id string) {
		t.Helper()
		if err := chromedp.Do(ctx, chromedp.Click(chromedp.ID(id))); err != nil {
			t.Fatalf("click %s: %v", id, err)
		}
	}
	text := func(id string) string {
		t.Helper()
		value, err := chromedp.Run(ctx, chromedp.Text(chromedp.ID(id)))
		if err != nil {
			t.Fatalf("read %s: %v", id, err)
		}

		return value
	}
	requireTokens := func(line string, tokens ...string) {
		t.Helper()
		t.Logf("summary: %s", line)
		for _, want := range tokens {
			if !strings.Contains(line, want) {
				t.Errorf("summary %q lacks %q", line, want)
			}
		}
	}

	for _, button := range []string{"create", "eval-a", "repeat-a", "eval-b", "enroll"} {
		click(button)
		waitForStatus(ctx, t, button)
	}
	click("copy")
	requireTokens(text("summary"),
		"ln-web prf probe v1", "create=ok", "prf.enabled=true", "evalA=32B", "repeatA=identical",
		"evalB=differs", "enroll=ok", "unlock=pending", "marker.age=")
	if !strings.Contains(text("marker"), "No earlier marker found") {
		t.Errorf("first visit marker = %q", text("marker"))
	}
	firstSeen := text("first-seen")
	if firstSeen == "" {
		t.Fatal("no firstSeen marker shown")
	}

	// Wait until the last step's results are stored, then reload the same tab: the virtual
	// authenticator and the page's IndexedDB both survive.
	if _, err := chromedp.Run(ctx, chromedp.Poll[bool]("!document.body.dataset.busy")); err != nil {
		t.Fatalf("wait for stored results: %v", err)
	}
	if err := chromedp.Do(ctx, chromedp.Reload(), chromedp.WaitEnabled(chromedp.ID("unlock"))); err != nil {
		t.Fatalf("reload: %v", err)
	}
	if stored := text("stored"); !strings.Contains(stored, "Stored credential: yes") ||
		!strings.Contains(stored, "Key chain enrolled: yes") {
		t.Errorf("stored state after reload = %q", stored)
	}
	if got := text("first-seen"); got != firstSeen {
		t.Errorf("firstSeen changed across reload: %q -> %q", firstSeen, got)
	}
	if marker := text("marker"); !strings.Contains(marker, "First seen") {
		t.Errorf("marker after reload = %q", marker)
	}

	click("unlock")
	waitForStatus(ctx, t, "unlock")
	click("copy")
	// The pre-reload tokens are restored, so this one line covers the whole run.
	requireTokens(text("summary"),
		"create=ok", "prf.enabled=true", "evalA=32B", "repeatA=identical", "evalB=differs",
		"enroll=ok", "unlock=ok", "derive=match", "extractable=false", "export=refused", "marker.age=")
	if found := seen.list(); len(found) != 0 {
		t.Errorf("browser reported problems: %v", found)
	}
}

// failedStatus matches a step failure, which the page writes as "<ErrorName>: <message>".
var failedStatus = regexp.MustCompile(`^[A-Za-z]*Error: `)

// waitForStatus waits until the step's status cell no longer says "not run".
func waitForStatus(ctx context.Context, t *testing.T, button string) {
	t.Helper()
	for {
		text, err := chromedp.Run(ctx, chromedp.Text(chromedp.ID(button+"-status")))
		if err != nil {
			t.Fatal(err)
		}
		if text != "not run" {
			if failedStatus.MatchString(text) {
				t.Fatalf("%s failed: %s", button, text)
			}

			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%s timed out", button)
		case <-time.After(100 * time.Millisecond):
		}
	}
}
