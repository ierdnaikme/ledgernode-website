package webtest

import (
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// The Dashboard. The fixture ends in October 2026, and the tests
// run on the real clock, so the Dashboard falls back to October (trap T3).

func TestDashboardFiguresAndChart(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "dashboard")
	run.waitFor(t, `document.getElementById("dashboard-figures") !== null`)
	if got := run.evalString(t, `location.hash`); got != "#/" && got != "" {
		t.Errorf("address = %q, want #/ or none", got)
	}

	if got := run.text(t, "dashboard-month"); got != "Oct 2026" {
		t.Errorf("month = %q, want Oct 2026", got)
	}
	now := run.evalString(t, `new Intl.DateTimeFormat("en", { month: "short", year: "numeric" }).format(new Date())`)
	if now != "Oct 2026" {
		if got, want := run.text(t, "dashboard-fallback"), "No transactions yet in "+now+". Showing Oct 2026."; got != want {
			t.Errorf("fallback = %q, want %q", got, want)
		}
	}
	// October's end is the fixture's last day: net worth is the two EUR balances on Accounts.
	if got := run.text(t, "dashboard-networth"); got != "€49,640.79" {
		t.Errorf("net worth = %q, want €49,640.79", got)
	}
	run.waitFor(t, `document.querySelector("#dashboard-chart canvas") !== null`)
	canvas := run.canvasIn(t, "dashboard-chart")
	if canvas.Count < 1 || canvas.Width <= 0 || canvas.Height <= 0 {
		t.Errorf("chart canvas = %+v", canvas)
	}
	run.screenshot(t, "dashboard", "light")
	run.screenshot(t, "dashboard", "dark")

	// The stepper moves to September and replaces the history entry; the figures match the vectors
	// (spending-total-eur-2026-09 112,655; income-total-eur-2026-09 280,000).
	entries := run.evalString(t, `String(history.length)`)
	run.click(t, "dashboard-prev")
	run.waitFor(t, `document.getElementById("dashboard-month")?.textContent === "Sep 2026"`)
	if got := run.evalString(t, `location.hash`); got != "#/dashboard?month=2026-09" {
		t.Errorf("address after stepping = %q", got)
	}
	if got := run.evalString(t, `String(history.length)`); got != entries {
		t.Errorf("stepping a month pushed a history entry: %s, was %s", got, entries)
	}
	if run.present(t, "dashboard-fallback") {
		t.Errorf("a month picked with the stepper is not a fallback")
	}
	for id, want := range map[string]string{
		"dashboard-spent":    "€1,126.55",
		"dashboard-income":   "€2,800.00",
		"dashboard-leftover": "+€1,673.45",
	} {
		if got := run.text(t, id); got != want {
			t.Errorf("%s = %q, want %q", id, got, want)
		}
	}
	run.waitFor(t, `document.getElementById("dashboard-next").disabled === false`)
	run.click(t, "dashboard-next")
	run.waitFor(t, `document.getElementById("dashboard-month")?.textContent === "Oct 2026"`)
	if got := run.evalString(t, `String(document.getElementById("dashboard-next").disabled)`); got != "true" {
		t.Errorf("Next is enabled on the latest month")
	}

	// A new currency never shows the old currency's figures under its own name while it loads.
	run.js(t, `window.__seen = []; new MutationObserver(() => window.__seen.push(document.getElementById("dashboard-networth")?.textContent ?? "")).observe(document.getElementById("dashboard-view"), { subtree: true, childList: true, characterData: true })`)
	run.selectValue(t, "currency-select", "RON")
	run.waitFor(t, `document.getElementById("dashboard-networth")?.textContent.startsWith("RON")`)
	if got := run.evalString(t, `window.__seen.filter(text => text.includes("49,640.79")).join("|")`); got != "" {
		t.Errorf("the EUR net worth showed during the switch to RON: %q", got)
	}
	run.selectValue(t, "currency-select", "EUR")
	run.waitFor(t, `document.getElementById("dashboard-networth")?.textContent === "€49,640.79"`)
	run.noProblems(t)
}

func TestDashboardShowsBothMismatchBanners(t *testing.T) {
	s, run := shared(t)
	publishShown(t, s, run, mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		anchors := content["anchors"].(map[string]any)
		balances := anchors["account_balances"].([]map[string]any)
		balances[0]["balance_minor"] = balances[0]["balance_minor"].(int64) + 1
		months := anchors["category_months"].([]map[string]any)
		months[0]["net_minor"] = months[0]["net_minor"].(int64) + 1
	}), 1)
	run.showTab(t, "dashboard", "dashboard-figures")
	for _, id := range []string{"mismatch-dashboard-account", "mismatch-dashboard-category"} {
		run.waitFor(t, `document.getElementById("`+id+`") !== null`)
		if text := run.text(t, id); text == "" {
			t.Errorf("%s names nothing", id)
		}
	}
	// D4: the numbers stay visible.
	if !run.present(t, "dashboard-networth") {
		t.Errorf("the figures are hidden under the banners")
	}
	run.noProblems(t)
}

// openDashboardLink clicks the first link matching selector on the Dashboard, checks the address it
// opens and the tab it selects, then goes Back to the Dashboard.
func (r *appRun) openDashboardLink(t *testing.T, selector, attribute, wantPrefix, tab string) {
	t.Helper()
	r.waitFor(t, `document.querySelector(`+jsString(selector)+`) !== null`)
	id := ""
	if attribute != "" {
		id = r.evalString(t, `document.querySelector(`+jsString(selector)+`).getAttribute(`+jsString(attribute)+`)`)
	}
	r.js(t, `document.querySelector(`+jsString(selector)+`).click()`)
	r.waitSelected(t, tab)
	if got := r.evalString(t, `location.hash`); got != wantPrefix+id {
		t.Errorf("%s opened %q, want %q", selector, got, wantPrefix+id)
	}
	r.js(t, `history.back()`)
	r.waitSelected(t, "dashboard")
	r.waitFor(t, `document.getElementById("dashboard-recent") !== null`)
}

func TestDashboardIsTheDefaultPageAndLinksToEachRoute(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	// After unlock the Dashboard is open without a click (RD2), marked New in the sidebar.
	run.waitSelected(t, "dashboard")
	if got := run.evalString(t, `document.querySelector("#tab-dashboard .tab-new")?.textContent ?? ""`); got != "New" {
		t.Errorf("New marker = %q", got)
	}
	run.waitFor(t, `document.getElementById("dashboard-recent") !== null && document.querySelectorAll("#dashboard-recent tbody tr").length === 6`)
	run.screenshot(t, "dashboard-full", "light")
	run.screenshot(t, "dashboard-full", "dark")

	run.openDashboardLink(t, "#dashboard-categories a[data-category-id]", "data-category-id", "#/categories?category=", "categories")
	run.openDashboardLink(t, "#dashboard-payees a[data-payee-id]", "data-payee-id", "#/payees?payee=", "payees")
	run.openDashboardLink(t, "#dashboard-accounts a[data-account-id]", "data-account-id", "#/transactions?account=", "transactions")
	run.openDashboardLink(t, "#dashboard-all-accounts", "", "#/accounts", "accounts")
	run.openDashboardLink(t, "#dashboard-all-transactions", "", "#/transactions", "transactions")

	// The address never holds a name (T14): only ids, as the links above checked.
	names := run.evalString(t, `[...document.querySelectorAll("#dashboard-payees .dash-name, #dashboard-accounts .dash-name")].map(n => n.textContent).join("|")`)
	if names == "" {
		t.Errorf("no payee or account names on the Dashboard")
	}

	// The fixture (minor 1) has no Needs review: no review row; the sync line is there.
	if run.present(t, "dashboard-review") {
		t.Errorf("the review row shows although Needs review is not offered")
	}
	if !run.present(t, "dashboard-sync") {
		t.Errorf("the sync row is missing")
	}

	// In the rail the New marker is a dot, and the tab is named "Dashboard (new)".
	run.click(t, "sidebar-fold")
	t.Cleanup(func() {
		_, _ = chromedp.Run(run.ctx, chromedp.Evaluate[bool](`(localStorage.removeItem("lnweb.sidebar"), true)`))
	})
	run.waitFor(t, railShown)
	if got := run.evalString(t, `document.getElementById("tab-dashboard").getAttribute("aria-label")`); got != "Dashboard (new)" {
		t.Errorf("rail name = %q", got)
	}
	run.click(t, "sidebar-fold")
	run.waitFor(t, sidebarOpen)
	run.noProblems(t)
}

func TestDashboardAttentionWithNeedsReview(t *testing.T) {
	s, run := newInboxSession(t)
	content := mirrorContentFrom(t, "mirror-1.1.json", 0, func(c map[string]any) {
		c["tables"].(map[string]any)["transaction_review_reasons"] = []any{
			map[string]any{
				"transaction_id": editedTxID, "reason": "uncategorized", "status": "active",
				"created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z",
			},
		}
	})
	version, _, err := s.phone.PublishInbox(t.Context(), content)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.waitSelected(t, "dashboard")
	// The reasons under the count load after the row itself: wait for them, or a slow run (as with
	// LNWEB_SCREENSHOTS) reads the row without its second line.
	run.waitFor(t, `document.querySelector("#dashboard-review .dash-sub") !== null`)
	if got := run.text(t, "dashboard-review"); got != "1\n1 transaction needs review\nUncategorized" {
		t.Errorf("review row = %q", got)
	}
	run.js(t, `document.getElementById("dashboard-review").click()`)
	run.waitSelected(t, "review")
	if got := run.evalString(t, `location.hash`); got != "#/review" {
		t.Errorf("review row opened %q", got)
	}
	run.noProblems(t)
}
