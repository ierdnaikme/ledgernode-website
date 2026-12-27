package webtest

import (
	"strings"
	"testing"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

func TestDataView(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "data")
	run.waitFor(t, `document.getElementById("data-status") !== null && document.getElementById("storage-persisted") !== null`)

	// Snapshot section: received line, version, schema, sizes, timing bar (total is the label, not a segment).
	if got := run.text(t, "snapshot-minor"); got != "1.1" {
		t.Errorf("snapshot-minor = %q, want 1.1", got)
	}
	if got := run.text(t, "snapshot-received"); got == "" {
		t.Errorf("snapshot-received is empty")
	}
	if got := run.text(t, "snapshot-timings-total"); !strings.HasPrefix(got, "Opened in ") || !strings.HasSuffix(got, " ms") {
		t.Errorf("snapshot-timings-total = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelectorAll('#snapshot-timings .share-part[data-step="total"]').length)`); got != "0" {
		t.Errorf("total should not appear as a timing bar segment, got %q", got)
	}
	if got := run.evalString(t, `String(document.querySelectorAll("#snapshot-timings .share-part").length > 0)`); got != "true" {
		t.Errorf("timing bar has no segments")
	}

	// Grouped row counts: readable names by default; Technical names switch shows raw table names.
	if got := run.evalString(t, `[...document.querySelectorAll("#snapshot-rows .data-group")].map(g => g.dataset.group).join(",")`); got != "money,names,receipts" {
		t.Errorf("row count groups on mirror 1.1 = %q, want money,names,receipts", got)
	}
	if got := run.evalString(t, `document.querySelector('#snapshot-rows td[data-table="user_accounts"]').previousElementSibling.textContent`); got != "Accounts" {
		t.Errorf("readable user_accounts label = %q, want Accounts", got)
	}
	run.click(t, "data-technical-names")
	run.waitFor(t, `document.querySelector('#snapshot-rows td[data-table="user_accounts"]').previousElementSibling.textContent === "user_accounts"`)
	run.click(t, "data-technical-names")
	run.waitFor(t, `document.querySelector('#snapshot-rows td[data-table="user_accounts"]').previousElementSibling.textContent === "Accounts"`)

	// P11: two cards; the Technical names switch in the header; the snapshot and this browser side by
	// side at 1440 px; icon-only copy buttons named for screen readers; a bar for every table.
	if got := run.evalString(t, `String(document.querySelectorAll("#data-panel > .card").length)`); got != "2" {
		t.Errorf("Data cards = %q, want 2", got)
	}
	if got := run.evalString(t, `String(document.querySelector("#data-panel .card-head #data-technical-names") !== null)`); got != "true" {
		t.Error("Technical names is not in the header")
	}
	if got := run.evalString(t, `String(Math.abs(document.getElementById("snapshot-info").getBoundingClientRect().top - document.getElementById("this-browser").getBoundingClientRect().top) < 1)`); got != "true" {
		t.Error("the snapshot and this browser are not side by side at 1440 px")
	}
	if got := run.evalString(t, `[...document.querySelectorAll("button.data-copy")].map(b => b.getAttribute("aria-label") + ":" + b.textContent.trim()).join("|")`); got != "Copy the encryption key fingerprint:|Copy the signing key fingerprint:" {
		t.Errorf("copy buttons = %q", got)
	}
	if got := run.evalString(t, `String([...document.querySelectorAll("#snapshot-rows tbody tr")].every(r => r.querySelector(".data-bar span") !== null))`); got != "true" {
		t.Error("a table row has no bar")
	}

	// Copy button on fingerprint (runs Clipboard API or selection fallback without errors).
	run.click(t, "copy-recipient-fingerprint")

	// Status line: green "Everything is in order." when storage is persisted and snapshot is fresh,
	// amber naming the problem when storage is not persisted.
	run.click(t, "lock-now")
	run.waitFor(t, `document.getElementById("unlock") !== null`)
	run.js(t, `navigator.storage.persisted = () => Promise.resolve(true)`)
	run.click(t, "unlock")
	// Right after an unlock the waiting screen shows its own Data panel until the snapshot opens, so
	// the status is read once that panel is gone: a read while it is replaced fails.
	run.waitFor(t, `document.getElementById("snapshot-contents") !== null && document.getElementById("data-status")?.dataset.status === "ok"`)
	if got := run.text(t, "data-status-title") + " / " + run.text(t, "data-status-line"); got != "Everything is in order / The snapshot is less than a day old and opened cleanly, its keys cannot leave this browser, and the browser will keep it." {
		t.Errorf("green status = %q", got)
	}
	run.screenshot(t, "data", "light")
	run.screenshot(t, "data", "dark")

	run.click(t, "lock-now")
	run.waitFor(t, `document.getElementById("unlock") !== null`)
	run.js(t, `navigator.storage.persisted = () => Promise.resolve(false)`)
	run.click(t, "unlock")
	run.waitFor(t, `document.getElementById("snapshot-contents") !== null && document.getElementById("data-status")?.dataset.status === "warn"`)
	if got := run.text(t, "data-status-title") + " / " + run.text(t, "data-status-line"); got != "Attention needed / Storage is not persisted." {
		t.Errorf("amber status = %q", got)
	}
	if got := run.evalString(t, `document.getElementById("storage-persisted").className`); got != "data-check warn" {
		t.Errorf("storage check class = %q", got)
	}
	run.screenshot(t, "data-warn", "light")

	// Restore persisted stub for the narrow layout check and later shared-session tests.
	run.click(t, "lock-now")
	run.waitFor(t, `document.getElementById("unlock") !== null`)
	run.js(t, `navigator.storage.persisted = () => Promise.resolve(true)`)
	run.click(t, "unlock")
	run.waitFor(t, `document.getElementById("data-status")?.dataset.status === "ok"`)

	// Narrow layout: no horizontal overflow at 768 px.
	if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
		emulation.SetDeviceMetricsOverrideParams{Width: 768, Height: 1024, DeviceScaleFactor: 1}); err != nil {
		t.Fatal(err)
	}
	overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](`document.documentElement.scrollWidth > 768`))
	if err != nil || overflow {
		t.Errorf("Data page scrolls horizontally at 768 px (err %v)", err)
	}

	run.noProblems(t)
}
