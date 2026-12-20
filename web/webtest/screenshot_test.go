package webtest

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

// screenshot saves a full-page PNG as <dir>/<name>-<scheme>.png when LNWEB_SCREENSHOTS names a
// directory, for a human to review. It does nothing otherwise, so CI never writes files. scheme is
// "light" or "dark": the page's prefers-color-scheme is emulated, which also exercises the charts'
// re-render on a scheme change.
func (r *appRun) screenshot(t *testing.T, name, scheme string) {
	t.Helper()
	r.capture(t, name, scheme, true)
}

// screenshotView saves only the visible viewport, for dialogs and popovers that sit in the top layer.
func (r *appRun) screenshotView(t *testing.T, name, scheme string) {
	t.Helper()
	r.capture(t, name, scheme, false)
}

// captureSettle is how long a screenshot waits for the re-render and the chart's own animation.
var captureSettle = 1500 * time.Millisecond

func (r *appRun) capture(t *testing.T, name, scheme string, full bool) {
	t.Helper()
	dir := os.Getenv("LNWEB_SCREENSHOTS")
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o750); err != nil { //nolint:gosec // a directory the developer named for review screenshots
		t.Fatal(err)
	}
	if _, err := chromedp.Call(r.ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{
		Features: []*emulation.MediaFeature{{Name: "prefers-color-scheme", Value: scheme}},
	}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(captureSettle) // the re-render and the chart's own animation
	var png []byte
	if full {
		png = r.fullPage(t)
	} else {
		var err error
		if png, err = chromedp.Run(r.ctx, chromedp.CaptureScreenshot()); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, name+"-"+scheme+".png")
	if err := os.WriteFile(path, png, 0o600); err != nil { //nolint:gosec // same directory
		t.Fatal(err)
	}
	t.Logf("screenshot: %s", path)
}

// fullPage captures the whole page at its current width. Chrome's own full-page capture
// (captureBeyondViewport, chromedp.FullScreenshot) resizes the window to 1x1 and back while a device
// metrics override is set: ListDetail measures the 1 px width, opens its narrow sheet and remounts
// the detail, which loses the detail's state (the Categories sort, seen in TestCategoriesView). So
// the viewport grows to the page's height at the same width instead, and comes back with its scroll.
func (r *appRun) fullPage(t *testing.T) []byte {
	t.Helper()
	type pageSize struct {
		Width  int64 `json:"width"`
		Height int64 `json:"height"`
		Full   int64 `json:"full"`
		X      int64 `json:"x"`
		Y      int64 `json:"y"`
	}
	size, err := chromedp.Run(r.ctx, chromedp.Evaluate[pageSize](`({ width: innerWidth, height: innerHeight,
		full: Math.ceil(document.documentElement.scrollHeight), x: Math.round(scrollX), y: Math.round(scrollY) })`))
	if err != nil {
		t.Fatal(err)
	}
	metrics := func(height int64) {
		if _, err := chromedp.Call(r.ctx, emulation.SetDeviceMetricsOverride,
			emulation.SetDeviceMetricsOverrideParams{Width: size.Width, Height: height, DeviceScaleFactor: 1}); err != nil {
			t.Fatal(err)
		}
	}
	metrics(max(size.Full, size.Height))
	time.Sleep(150 * time.Millisecond) // the layout at the new height
	png, err := chromedp.Run(r.ctx, chromedp.CaptureScreenshot())
	if err != nil {
		t.Fatal(err)
	}
	metrics(size.Height)
	if _, err := chromedp.Run(r.ctx, chromedp.Evaluate[bool](fmt.Sprintf(`(scrollTo(%d, %d), true)`, size.X, size.Y))); err != nil {
		t.Fatal(err)
	}

	return png
}

// roomForScreenshots gives a test on the shared session that takes `shots` screenshots the time they
// need when LNWEB_SCREENSHOTS is set: each waits captureSettle, and the shared session's own budget
// (loadTimeout) is sized for the test alone. It changes nothing otherwise.
func (r *appRun) roomForScreenshots(t *testing.T, shots int) {
	t.Helper()
	if os.Getenv("LNWEB_SCREENSHOTS") == "" || sharedSession == nil {
		return
	}
	ctx, cancel := context.WithTimeout(sharedSession.browser, loadTimeout+time.Duration(shots)*(captureSettle+time.Second))
	t.Cleanup(cancel)
	r.ctx = ctx
}

// TestWidthScreenshots saves every surface of the quick entry work at 1440, 1180, 820 and 600 px in both
// schemes, for a human to review (quick-entry plan, Q8). It runs only when LNWEB_SCREENSHOTS names a
// directory.
func TestWidthScreenshots(t *testing.T) {
	if os.Getenv("LNWEB_SCREENSHOTS") == "" {
		t.Skip("LNWEB_SCREENSHOTS is not set")
	}
	captureSettle = 350 * time.Millisecond // dialogs have no chart; the whole run shares one 60 s budget
	t.Cleanup(func() { captureSettle = 1500 * time.Millisecond })
	s, run := newInboxSession(t)
	var flagged []string
	base := mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		for _, row := range content["tables"].(map[string]any)["transactions"].([]any) {
			tx := row.(map[string]any)
			if tx["type"] == "expense" && len(flagged) < 4 && tx["id"] != editedTxID {
				flagged = append(flagged, tx["id"].(string))
			}
		}
		reasons := []string{"uncategorized", "missing_payee", "low_confidence_date", "possible_duplicate"}
		var rows []any
		for i, id := range flagged {
			rows = append(rows, map[string]any{
				"transaction_id": id, "reason": reasons[i], "status": "active",
				"created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z",
			})
		}
		content["tables"].(map[string]any)["transaction_review_reasons"] = rows
	})
	version, _, err := s.phone.PublishInbox(t.Context(), base)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	both := func(name string, width int64) {
		for _, scheme := range []string{"light", "dark"} {
			run.screenshotView(t, fmt.Sprintf("%s-%d", name, width), scheme)
		}
	}
	tab := func(id string) {
		run.js(t, `document.getElementById("tab-`+id+`").click()`)
		run.waitFor(t, `document.getElementById("tab-`+id+`").getAttribute("aria-selected") === "true"`)
	}
	closePalette := func() {
		run.js(t, `document.getElementById("qe-close").click()`)
		run.waitFor(t, `document.getElementById("quick-entry") === null`)
	}
	ids, err := json.Marshal(bulkMixedTargets(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, size := range [][2]int64{{1440, 900}, {1180, 820}, {820, 1180}, {600, 900}} {
		width := size[0]
		run.viewport(t, size[0], size[1])
		tab("transactions")
		run.waitFor(t, `document.querySelector("input.tx-select") !== null`)
		// The palette in add mode.
		run.openQuick(t)
		both("add-empty", width)
		run.js(t, `document.getElementById("qe-word-payee").click()`)
		run.waitFor(t, `document.getElementById("qe-word-input") !== null`)
		both("add-payee", width)
		run.pickWord(t, "category", groceriesID)
		run.setInput(t, "qe-amount", "12.50")
		run.js(t, `document.getElementById("qe-amount").focus()`)
		both("add-amount-focus", width)
		closePalette()
		// The edit palette: the account word open, the changes listed.
		run.openRowAction(t, editedTxID, "edit")
		run.setInput(t, "qe-note", "changed from the website")
		run.pickWord(t, "category", groceriesID)
		run.js(t, `document.getElementById("qe-word-account").click()`)
		run.waitFor(t, `document.getElementById("qe-options") !== null`)
		run.click(t, "qe-changes")
		run.waitFor(t, `document.querySelectorAll("#qe-changes-list li").length === 2`)
		both("edit", width)
		// A short window: the options panel must still sit under the whole sentence.
		run.viewport(t, size[0], 520)
		both("edit-short", width)
		run.viewport(t, size[0], size[1])
		closePalette()
		run.openRowAction(t, deletedTxID, "delete")
		both("delete", width)
		closePalette()
		opening := `document.querySelector('#transactions-table tr.tx-row[data-transaction-id="` + openingTxID + `"]')`
		for i := 0; i < 8 && run.evalString(t, `String(`+opening+` !== null)`) != "true"; i++ {
			shown := run.evalInt(t, `document.querySelectorAll("#transactions-table tr.tx-row").length`)
			run.click(t, "transactions-show-more")
			run.waitFor(t, fmt.Sprintf(`document.querySelectorAll("#transactions-table tr.tx-row").length > %d`, shown))
		}
		run.js(t, opening+`.click()`)
		run.waitDialog(t, "quick-entry")
		run.waitFor(t, `document.getElementById("quick-entry").dataset.mode === "blocked"`)
		both("blocked", width)
		run.click(t, "qe-blocked-close")
		run.waitFor(t, `document.getElementById("quick-entry") === null`)
		// The Waiting panel, with an entry in it.
		run.openQuick(t)
		run.addExpense(t, "Kaufland", "12.50", "sent")
		both("add-toast", width)
		closePalette()
		run.openWaiting(t)
		both("waiting", width)
		run.closeWaiting(t)
		// The selection bar and the bulk palette.
		run.js(t, `for (const id of `+string(ids)+`) { document.querySelector('input.tx-select[data-transaction-id="' + id + '"]')?.click(); }`)
		run.waitFor(t, `document.getElementById("selection-bar") !== null`)
		both("bar", width)
		run.js(t, `document.querySelector('#selection-bar [data-bulk="editCategory"]').click()`)
		run.waitDialog(t, "quick-entry")
		run.waitFor(t, `document.getElementById("qe-word-input") !== null`)
		both("bulk-open", width)
		run.pickWord(t, "category", groceriesID)
		run.waitFor(t, `document.querySelector("#qe-bulk-preview .bk-line.skip") !== null`)
		both("bulk-preview", width)
		run.js(t, `document.querySelector('[data-bulk-action="delete"]').click()`)
		run.waitFor(t, `document.getElementById("qe-bulk-delete-text") !== null`)
		both("bulk-delete", width)
		closePalette()
		run.js(t, `document.getElementById("selection-clear").click()`)
		// Needs Review.
		tab("review")
		run.waitFor(t, `document.querySelectorAll('#review-list [role=option]').length >= 1`)
		both("review", width)
		run.pickReview(t, "uncategorized", flagged[0])
		run.js(t, `document.querySelector('#review-detail [data-review-word="category"]').click()`)
		run.waitFor(t, `document.getElementById("picker") !== null`)
		both("review-picker", width)
		run.js(t, `document.querySelector('#picker input').dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true}))`)
		run.waitFor(t, `document.getElementById("picker") === null`)
		run.pickReview(t, "missing_payee", flagged[1])
		run.js(t, reviewDetail("missing_payee", flagged[1])+`.querySelector('[data-open]').click()`)
		run.waitDialog(t, "quick-entry")
		run.waitFor(t, `document.activeElement?.id === "qe-word-input"`)
		both("review-open", width)
		closePalette()
		run.closeReviewSheet(t)
	}
	run.noProblems(t)
}
