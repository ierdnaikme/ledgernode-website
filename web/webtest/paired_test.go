package webtest

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"

	"github.com/ierdnaikme/ledgernode-website/internal/chrometest"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
)

// One paired session that the sync and view tests share (Phase 1 plan M21): one lnweb, one Chrome
// with a PRF passkey, one pairing. Building and pairing once keeps the slow CI runners inside their
// limits; each test reloads and unlocks, so it starts from a locked page with the cached snapshot.
// Tests that revoke or wipe make their own installation instead.

type pairedSession struct {
	proxyPort string
	server    lnwebServer
	requests  *requestLog
	phone     *phonesim.Phone
	deviceID  string
	// browser lives as long as the package's tests; each test derives a deadline from it.
	browser context.Context
	seen    *chrometest.Problems
	// one test at a time drives the shared browser.
	mutex sync.Mutex
}

// sharedRequestsBeforeWaiting is how many API requests a rate window may hold when a test on the
// shared session starts; past it, the test waits for the next window. A test makes 6 to 12 (counted
// 2026-12-15), so 30 are left of httpx.DefaultPerMinute, enough for the busiest test.
const sharedRequestsBeforeWaiting = 90

var (
	sharedOnce    sync.Once
	sharedSession *pairedSession
	sharedErr     error
	sharedCleanup []func()
)

func TestMain(m *testing.M) {
	code := m.Run()
	for i := len(sharedCleanup) - 1; i >= 0; i-- {
		sharedCleanup[i]()
	}
	os.Exit(code)
}

// shared returns the paired session, setting it up on first use, and holds it for this test. The
// page is reloaded and unlocked, ready to drive with run.
func shared(t *testing.T) (*pairedSession, *appRun) {
	t.Helper()
	if chrometest.Find() == "" {
		t.Skip("no Chrome found")
	}
	sharedOnce.Do(func() {
		sharedSession, sharedErr = setUpShared(t)
	})
	if sharedErr != nil {
		t.Fatalf("set up the shared paired session: %v", sharedErr)
	}
	if sharedSession == nil {
		t.Fatal("the shared paired session failed to set up in an earlier test")
	}
	s := sharedSession
	s.mutex.Lock()
	t.Cleanup(s.mutex.Unlock)
	s.requests.window.makeRoom(t, sharedRequestsBeforeWaiting)
	s.requests.setIntercept(nil)
	t.Cleanup(func() { s.requests.setIntercept(nil) })
	ctx, cancel := context.WithTimeout(s.browser, loadTimeout)
	t.Cleanup(cancel)
	run := &appRun{ctx: ctx, seen: s.seen, requests: s.requests}
	t.Cleanup(func() {
		// Leave the shared browser as the next test expects it: default viewport and colour scheme.
		clean, stop := context.WithTimeout(s.browser, 10*time.Second)
		defer stop()
		_, _ = chromedp.Call(clean, emulation.ClearDeviceMetricsOverride, cdp.Empty{})
		_, _ = chromedp.Call(clean, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{})
	})
	// Each test starts on the default page: the address keeps the route across a reload (redesign
	// plan RD1), so the previous test's page is cleared first.
	if _, err := chromedp.Run(ctx, chromedp.Evaluate[bool](`(location.protocol.startsWith("http") && location.hash !== ""
		? history.replaceState(null, "", location.pathname + location.search) : undefined, true)`)); err != nil {
		t.Fatal(err)
	}
	run.reloadAndUnlock(t)

	return s, run
}

// showFixture publishes spec/vectors/mirror-1.1.json on the shared session and waits until the
// page shows it: the Phase 0 view tests' data, so their expected totals are unchanged.
func showFixture(t *testing.T) *appRun {
	t.Helper()
	s, run := shared(t)
	version, _, err := s.phone.Publish(t.Context(), mirrorContent(t, 0), 1)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)

	return run
}

// setUpShared runs outside any one test's lifetime: its servers and browser live until TestMain
// ends. It cannot use t.TempDir or t.Cleanup for them.
func setUpShared(t *testing.T) (*pairedSession, error) {
	root := repoRoot(t)
	temp, err := os.MkdirTemp("", "lnweb-webtest-")
	if err != nil {
		return nil, err
	}
	sharedCleanup = append(sharedCleanup, func() { _ = os.RemoveAll(temp) })
	dist := filepath.Join(temp, "dist")
	binary := filepath.Join(temp, "lnweb")
	for _, arguments := range [][]string{{"run", "./cmd/webbuild", "--out", dist}, {"build", "-o", binary, "./cmd/lnweb"}} {
		if err := goCommand(root, arguments...); err != nil {
			return nil, err
		}
	}
	dataDir := filepath.Join(temp, "data")
	if err := os.Mkdir(dataDir, 0o700); err != nil {
		return nil, err
	}
	server, stop, err := startLnweb(binary, dataDir, "--assets-dir", dist)
	if err != nil {
		return nil, err
	}
	sharedCleanup = append(sharedCleanup, stop)
	requests := &requestLog{}
	proxyPort, closeProxy, err := requests.startProxy(server.port)
	if err != nil {
		return nil, err
	}
	sharedCleanup = append(sharedCleanup, closeProxy)

	allocator, cancelAllocator := chromedp.NewExecAllocator(context.Background(),
		append(chromedp.DefaultExecAllocatorOptions[:], chromedp.ExecPath(chrometest.Find()), chromedp.Headless)...)
	browser, cancelBrowser := chromedp.NewContext(allocator)
	sharedCleanup = append(sharedCleanup, cancelAllocator, cancelBrowser)
	s := &pairedSession{proxyPort: proxyPort, server: server, requests: requests, browser: browser, seen: &chrometest.Problems{}}
	if err := s.seen.Watch(browser); err != nil {
		return nil, err
	}
	if _, err := chromedp.Run(browser, chromedp.Navigate("about:blank")); err != nil {
		return nil, fmt.Errorf("start Chrome: %w", err)
	}
	if err := chrometest.EnableLog(browser); err != nil {
		return nil, err
	}
	if _, err := chrometest.VirtualAuthenticator(browser, true); err != nil {
		return nil, err
	}
	// The phone's requests count against the same rate window as the browser's.
	phoneClient := &http.Client{Transport: countedTransport{next: directTransport{port: server.port}, window: &requests.window}, Timeout: 30 * time.Second}
	s.phone, err = phonesim.New(phonesim.WithHTTPClient(phoneClient))
	if err != nil {
		return nil, err
	}
	claimQR := `{"origin":"http://localhost:` + proxyPort + `","protocol":"ln-web-claim","setup_token":"` + server.setupToken + `","v":1}`
	ctx, cancel := context.WithTimeout(browser, 2*loadTimeout)
	defer cancel()
	if err := s.phone.Claim(ctx, claimQR); err != nil {
		return nil, err
	}
	if err := chromedp.Do(ctx, chromedp.Navigate("http://localhost:"+proxyPort+"/")); err != nil {
		return nil, err
	}
	run := &appRun{ctx: ctx, seen: s.seen, requests: requests}
	pairingQR := run.startPairing(t)
	var pairing struct {
		BrowserDeviceID string `json:"browser_device_id"`
	}
	if err := json.Unmarshal([]byte(pairingQR), &pairing); err != nil {
		return nil, err
	}
	s.deviceID = pairing.BrowserDeviceID
	if err := s.phone.CompletePairing(ctx, pairingQR); err != nil {
		return nil, err
	}
	run.waitFor(t, `document.getElementById("waiting") !== null`)

	return s, nil
}

// reloadAndUnlock reloads the page, which drops the worker and its keys, and unlocks again. The
// address, and so the open page, is kept.
func (r *appRun) reloadAndUnlock(t *testing.T) {
	t.Helper()
	if err := chromedp.Do(r.ctx, chromedp.Reload()); err != nil {
		t.Fatal(err)
	}
	r.waitFor(t, `document.getElementById("unlock") !== null`)
	r.click(t, "unlock")
	r.waitFor(t, `document.getElementById("unlock") === null`)
}

// rowCount reads the data panel's row count for one table, or -1 when none is shown.
func (r *appRun) rowCount(t *testing.T, table string) int {
	t.Helper()
	text, err := chromedp.Run(r.ctx, chromedp.Evaluate[string](
		`document.querySelector('#snapshot-rows td[data-table=`+jsString(table)+`]')?.textContent ?? "-1"`))
	if err != nil {
		t.Fatalf("read the %s row count: %v", table, err)
	}
	n, err := strconv.Atoi(strings.TrimSpace(text))
	if err != nil {
		t.Fatalf("row count %q: %v", text, err)
	}

	return n
}

// waitForVersion waits until the page shows snapshot version v, within d.
func (r *appRun) waitForVersion(t *testing.T, v int64, d time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(r.ctx, d)
	defer cancel()
	expression := fmt.Sprintf(`document.getElementById("snapshot-version")?.textContent === "%d"`, v)
	if _, err := chromedp.Run(ctx, chromedp.Poll[bool](expression)); err != nil {
		shown, _ := chromedp.Run(r.ctx, chromedp.Evaluate[string](`document.getElementById("snapshot-version")?.textContent ?? "none"`))
		t.Fatalf("version %d did not appear within %s (shown: %s; problems: %v)", v, d, shown, r.seen.List())
	}
}

// mirrorContent returns the content of spec/vectors/mirror-1.1.json with extra copies of one
// expense (and its ledger entries), with the anchors recomputed, so the phone's numbers still
// match. extra = 0 gives the vector's own content.
func mirrorContent(t *testing.T, extra int) []byte {
	t.Helper()

	return mirrorContentFrom(t, "mirror-1.1.json", extra, nil)
}

// mirrorContentFrom is mirrorContent over either mirror vector, with a last edit applied to the
// decoded content after the anchors are recomputed (to break an anchor, or change the language).
func mirrorContentFrom(t *testing.T, vectorFile string, extra int, edit func(content map[string]any)) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(repoRoot(t), "spec", "vectors", vectorFile)) //nolint:gosec // fixed path
	if err != nil {
		t.Fatal(err)
	}
	var vector struct {
		Content map[string]any `json:"content"`
	}
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.UseNumber()
	if err := decoder.Decode(&vector); err != nil {
		t.Fatal(err)
	}
	content := vector.Content
	tables := content["tables"].(map[string]any)
	transactions := tables["transactions"].([]any)
	entries := tables["ledger_entries"].([]any)
	var model map[string]any
	for _, row := range transactions {
		tx := row.(map[string]any)
		if tx["type"] == "expense" && tx["category_id"] != nil {
			model = tx
		}
	}
	for i := range extra {
		id := fmt.Sprintf("FFFFFFFF-0000-4000-8000-%012d", i)
		copyTx := map[string]any{}
		for k, v := range model {
			copyTx[k] = v
		}
		copyTx["id"] = id
		transactions = append(transactions, copyTx)
		n := 0
		for _, row := range entries {
			entry := row.(map[string]any)
			if entry["transaction_id"] != model["id"] {
				continue
			}
			copyEntry := map[string]any{}
			for k, v := range entry {
				copyEntry[k] = v
			}
			copyEntry["id"] = fmt.Sprintf("EEEEEEEE-0000-4000-8000-%08d%04d", i, n)
			copyEntry["transaction_id"] = id
			entries = append(entries, copyEntry)
			n++
		}
	}
	tables["transactions"] = transactions
	tables["ledger_entries"] = entries
	data, err := json.Marshal(content)
	if err != nil {
		t.Fatal(err)
	}
	minor := mirrorschema.MinorWith(func(table string) bool { return tables[table] != nil })
	parsed, err := mirrorschema.Parse(data, minor, mirrorschema.SupportedMinor)
	if err != nil {
		t.Fatal(err)
	}
	anchors := mirrorschema.ComputeAnchors(parsed)
	balances := make([]map[string]any, 0, len(anchors.AccountBalances))
	for _, b := range anchors.AccountBalances {
		balances = append(balances, map[string]any{"account_id": b.AccountID, "balance_minor": b.BalanceMinor, "currency": b.Currency})
	}
	months := make([]map[string]any, 0, len(anchors.CategoryMonths))
	for _, c := range anchors.CategoryMonths {
		months = append(months, map[string]any{"category_id": c.CategoryID, "currency": c.Currency, "month": c.Month, "net_minor": c.NetMinor})
	}
	content["anchors"] = map[string]any{"account_balances": balances, "category_months": months, "months": anchors.Months}
	if edit != nil {
		edit(content)
	}
	data, err = json.Marshal(content)
	if err != nil {
		t.Fatal(err)
	}

	return data
}
