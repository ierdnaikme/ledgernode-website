package webtest

import (
	"fmt"
	"strconv"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
)

const detailColumn = `#categories-detail thead th:nth-child(%d)`

// sortState returns the aria-sort of the four drill-down headers, for example "ascending none none none".
func (r *appRun) sortState(t *testing.T) string {
	t.Helper()

	return r.evalString(t, `[...document.querySelectorAll("#categories-detail thead th")].map(th => th.getAttribute("aria-sort")).join(" ")`)
}

func (r *appRun) detailColumnText(t *testing.T, column int) string {
	t.Helper()

	return r.evalString(t, `[...document.querySelectorAll("#categories-detail tbody tr")].map(r => r.cells[`+strconv.Itoa(column)+`].textContent).join("|")`)
}

func (r *appRun) clickDetailHeader(t *testing.T, column int) {
	t.Helper()
	if err := chromedp.Do(r.ctx, chromedp.Click(fmt.Sprintf(detailColumn, column)+" button")); err != nil {
		t.Fatal(err)
	}
}

func (r *appRun) selectValue(t *testing.T, id, value string) {
	t.Helper()
	if _, err := chromedp.Run(r.ctx, chromedp.Evaluate[bool](`(() => { const s = document.getElementById("`+id+`");
		s.value = "`+value+`"; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`)); err != nil {
		t.Fatal(err)
	}
}

func (r *appRun) evalString(t *testing.T, expression string) string {
	t.Helper()
	value, err := chromedp.Run(r.ctx, chromedp.Evaluate[string](expression))
	if err != nil {
		t.Fatal(err)
	}

	return value
}

// openTab opens a view tab once the app has settled. The Dashboard is the default tab and loads
// asynchronously: its content grows the page (and Chrome re-clamps the scroll position) while the
// click is being delivered, so a click aimed at a tab can land beside it. This was seen under -race,
// where the test side is slow: "mousedown 577,80 DIV" instead of the tab, then a page 1022 px
// tall that had been 435 px a moment before (on Accounts, then the default). Waiting for the open
// view's final layout (the Dashboard's or Accounts') makes the click land on the tab every time.
func (r *appRun) openTab(t *testing.T, id string) {
	t.Helper()
	r.waitFor(t, `document.getElementById("tab-`+id+`") !== null
		&& (document.getElementById("tab-accounts")?.getAttribute("aria-selected") !== "true"
			|| (document.querySelector("#accounts-view [role=status]") === null
				&& (document.getElementById("accounts-list") !== null || document.getElementById("accounts-empty") !== null)))
		&& (document.getElementById("tab-dashboard")?.getAttribute("aria-selected") !== "true"
			|| document.getElementById("dashboard-empty") !== null
			|| (document.getElementById("dashboard-recent") !== null && document.getElementById("dashboard-chart") !== null))`)
	if err := chromedp.Do(r.ctx, chromedp.Click(chromedp.ID("tab-"+id))); err != nil {
		t.Fatal(err)
	}
	r.waitFor(t, `document.getElementById("tab-`+id+`").getAttribute("aria-selected") === "true"`)
}

func TestCategoriesView(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "categories")
	run.waitFor(t, `document.getElementById("categories-summary") !== null`)

	// The default period is the latest full month. The latest EUR transaction is on 2026-10-25, not
	// the month's last day, so October counts as in progress and the default is September 2026.
	// From snapshot.json, EUR expenses in 2026-09 (the 09-12 split is Groceries 770 + Household 340):
	// Transport 5000 + Rent 90000 + Groceries (9717 + 770 + 4049 = 14536) + Dining out 2779
	// + Household 340 = 112,655 minor units.
	if got := run.evalString(t, `document.getElementById("period-select").value`); got != "month:2026-09" {
		t.Errorf("default period = %q", got)
	}
	if got := run.text(t, "categories-summary"); got != "€1,126.55 spent in Sep 2026: €3.87 less than in Sep 2025" {
		t.Errorf("EUR summary = %q", got)
	}
	run.waitFor(t, `document.querySelector("#categories-chart canvas") !== null`)
	canvas := run.canvasIn(t, "categories-chart")
	if canvas.Count < 1 || canvas.Width <= 0 || canvas.Height <= 0 {
		t.Errorf("chart canvas = %+v", canvas)
	}
	// ListDetail rows (R27): name and amount in net-spending order.
	if got := run.evalString(t, `[...document.querySelectorAll("#categories-list .category-row")].map(r => r.querySelector(".cr-name").textContent + ": " + r.querySelector(".pr-amount").textContent).join("|")`); got !=
		"Rent and utilities: €900.00|Groceries: €145.36|Transport: €50.00|Dining out: €27.79|Household: €3.40" {
		t.Errorf("category rows = %q", got)
	}
	// Compare with select (R27): switching between Same month last year, Previous month and Average
	// month changes the comparison chips on the rows.
	chips := func() string {
		return run.evalString(t, `[...document.querySelectorAll("#categories-list .change-chip")].map(c => c.textContent).join("|")`)
	}
	lastYearChips := chips()
	if lastYearChips == "" {
		t.Errorf("lastYear comparison chips are empty")
	}
	run.selectValue(t, "categories-compare", "previous")
	run.waitFor(t, `document.getElementById("yoy") === null`)
	previousChips := chips()
	if previousChips == lastYearChips {
		t.Errorf("previous chips (%q) did not change from lastYear (%q)", previousChips, lastYearChips)
	}
	run.selectValue(t, "categories-compare", "average")
	run.waitFor(t, `[...document.querySelectorAll("#categories-list .change-chip")].map(c => c.textContent).join("|") !== "`+previousChips+`"`)
	averageChips := chips()
	if averageChips == previousChips || averageChips == lastYearChips {
		t.Errorf("average chips (%q) did not differ from previous (%q) and lastYear (%q)", averageChips, previousChips, lastYearChips)
	}
	run.selectValue(t, "categories-compare", "lastYear")
	run.waitFor(t, `document.getElementById("yoy") !== null`)

	time.Sleep(1500 * time.Millisecond) // the treemap's entry animation
	run.hover(t, "categories-chart")

	canvas = run.canvasIn(t, "categories-chart") // hover scrolled the page
	// A real click on the canvas: the largest category (Rent and utilities, 90000 of 112655) is laid
	// out first, in the top left corner of the treemap.
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseMoved, X: canvas.X + 30, Y: canvas.Y + 30})
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMousePressed, X: canvas.X + 30, Y: canvas.Y + 30,
		Button: input.MouseButtonLeft, ClickCount: 1})
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseReleased, X: canvas.X + 30, Y: canvas.Y + 30,
		Button: input.MouseButtonLeft, ClickCount: 1})
	run.waitFor(t, `document.getElementById("category-detail") !== null`)
	if got := run.evalString(t, `location.hash`); got == "#/categories" {
		t.Errorf("route did not carry picked category after treemap click: %q", got)
	}
	// Rent: one transaction, 2026-09-03, Casa Landlord, 90000, no note.
	if got := run.evalString(t, `[...document.querySelectorAll("#categories-detail tbody tr")].map(r => [...r.cells].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Sep 3, 2026 / Casa Landlord / €900.00 / " {
		t.Errorf("Rent rows = %q", got)
	}
	if got := run.text(t, "categories-detail-total"); got != "€900.00" {
		t.Errorf("Rent total = %q", got)
	}
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseMoved, X: 1, Y: 1})
	run.screenshot(t, "categories", "light")
	run.screenshot(t, "categories", "dark")

	// The listbox does the same for the keyboard: Groceries has a split leg (770) among three rows.
	run.evalString(t, `(document.querySelectorAll('#categories-list [role="option"]')[1].click(), "")`)
	run.waitFor(t, `document.querySelectorAll("#categories-detail tbody tr").length === 3`)
	// Category detail (R28): four figures, twelve monthly bars, payees summing to the category total,
	// and sortable transactions.
	if got := run.evalString(t, `String(document.querySelectorAll("#category-detail-figures .figure-tile").length)`); got != "4" {
		t.Errorf("category detail figures count = %q, want 4", got)
	}
	if got := run.text(t, "category-detail-period"); got != "€145.36" {
		t.Errorf("category detail period figure = %q", got)
	}
	run.waitFor(t, `document.querySelector("#category-detail-bars canvas") !== null`)
	barsCanvas := run.canvasIn(t, "category-detail-bars")
	if barsCanvas.Count < 1 || barsCanvas.Width <= 0 || barsCanvas.Height <= 0 {
		t.Errorf("category detail bars canvas = %+v", barsCanvas)
	}
	if got := run.evalString(t, `String(document.querySelectorAll("#category-detail-payees li").length > 0)`); got != "true" {
		t.Errorf("category detail payees missing")
	}
	// Clicking a payee link in the category detail opens that payee, and Back returns to Categories.
	run.evalString(t, `(document.querySelector("#category-detail-payees a.cd-payee-link").click(), "")`)
	run.waitFor(t, `location.hash.startsWith("#/payees?payee=")`)
	run.js(t, `history.back()`)
	run.waitFor(t, `location.hash.startsWith("#/categories?category=") && document.querySelectorAll("#categories-detail tbody tr").length === 3`)
	if got := run.evalString(t, `[...document.querySelectorAll("#categories-detail tbody tr")].map(r => r.cells[0].textContent + " " + r.cells[2].textContent).join("|")`); got !=
		"Sep 6, 2026 €97.17|Sep 12, 2026 €7.70|Sep 20, 2026 €40.49" {
		t.Errorf("Groceries rows = %q", got)
	}
	if got := run.text(t, "categories-detail-total"); got != "€145.36" {
		t.Errorf("Groceries total = %q", got)
	}

	// Sorting. The default is Date ascending, and the headers are buttons with an accessible name.
	if got := run.sortState(t); got != "ascending none none none" {
		t.Errorf("default sort = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#categories-detail thead th button")].map(b => b.getAttribute("aria-label")).join("|")`); got !=
		"Sort by date|Sort by payee|Sort by amount|Sort by note" {
		t.Errorf("sort button names = %q", got)
	}
	// Amount: the first click is largest first, the second flips it.
	run.clickDetailHeader(t, 3)
	run.waitFor(t, `document.querySelector("#categories-detail thead th:nth-child(3)").getAttribute("aria-sort") === "descending"`)
	if got := run.sortState(t); got != "none none descending none" {
		t.Errorf("sort after one Amount click = %q", got)
	}
	if got := run.detailColumnText(t, 2); got != "€97.17|€40.49|€7.70" {
		t.Errorf("Amount descending = %q", got)
	}
	if got := run.text(t, "categories-detail-total"); got != "€145.36" {
		t.Errorf("total after sorting = %q", got)
	}
	run.screenshot(t, "categories-sorted", "light")
	run.screenshot(t, "categories-sorted", "dark")
	run.clickDetailHeader(t, 3)
	run.waitFor(t, `document.querySelector("#categories-detail thead th:nth-child(3)").getAttribute("aria-sort") === "ascending"`)
	if got := run.detailColumnText(t, 2); got != "€7.70|€40.49|€97.17" {
		t.Errorf("Amount ascending = %q", got)
	}
	// Payee: ascending first, in the page's own collation.
	run.clickDetailHeader(t, 2)
	run.waitFor(t, `document.querySelector("#categories-detail thead th:nth-child(2)").getAttribute("aria-sort") === "ascending"`)
	if got := run.evalString(t, `(() => { const c = new Intl.Collator("en", { sensitivity: "base", numeric: true });
		const p = [...document.querySelectorAll("#categories-detail tbody tr")].map(r => r.cells[1].textContent);
		return p.every((v, i) => i === 0 || c.compare(p[i - 1], v) <= 0) ? "ok" : p.join("|"); })()`); got != "ok" {
		t.Errorf("Payee ascending = %q", got)
	}
	// The keyboard: focus the Date header and press Enter (ascending), then Enter again (descending).
	if err := chromedp.Do(run.ctx, chromedp.Focus(fmt.Sprintf(detailColumn, 1)+" button"), chromedp.KeyEvent(kb.Enter)); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.querySelector("#categories-detail thead th:nth-child(1)").getAttribute("aria-sort") === "ascending"`)
	if got := run.detailColumnText(t, 0); got != "Sep 6, 2026|Sep 12, 2026|Sep 20, 2026" {
		t.Errorf("Date ascending = %q", got)
	}
	if err := chromedp.Do(run.ctx, chromedp.KeyEvent(kb.Enter)); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.querySelector("#categories-detail thead th:nth-child(1)").getAttribute("aria-sort") === "descending"`)
	if got := run.detailColumnText(t, 0); got != "Sep 20, 2026|Sep 12, 2026|Sep 6, 2026" {
		t.Errorf("Date descending = %q", got)
	}
	// Another category keeps the sort; the footer total follows the category.
	run.clickDetailHeader(t, 3)
	run.waitFor(t, `document.querySelector("#categories-detail thead th:nth-child(3)").getAttribute("aria-sort") === "descending"`)
	run.evalString(t, `(document.querySelectorAll('#categories-list [role="option"]')[3].click(), "")`)
	run.waitFor(t, `document.getElementById("categories-detail-total")?.textContent === "€27.79"`)
	if got := run.sortState(t); got != "none none descending none" {
		t.Errorf("sort after switching category = %q", got)
	}
	run.evalString(t, `(document.querySelectorAll('#categories-list [role="option"]')[1].click(), "")`)
	run.waitFor(t, `document.querySelectorAll("#categories-detail tbody tr").length === 3`)
	if got := run.detailColumnText(t, 2); got != "€97.17|€40.49|€7.70" {
		t.Errorf("Groceries after switching back = %q", got)
	}

	// December 2025: spending 87500 + 19054 + 5000 + 3911 - 8999 = 106,466; the refund exceeds
	// Household's spending (none), so it leaves the treemap and shows in the refunds line.
	// The picked category (Groceries) lives in the route (RD5, T7), so it outlives the period change,
	// while the transaction table sort resets for the new period.
	run.selectValue(t, "period-select", "month:2025-12")
	run.waitFor(t, `document.getElementById("categories-refunds") !== null`)
	if got := run.text(t, "categories-summary"); got != "€1,064.66 spent in Dec 2025: €3.38 more than in Dec 2024" {
		t.Errorf("Dec 2025 summary = %q", got)
	}
	if got := run.text(t, "categories-refunds"); got != "Refunds exceeding spending: Household -€89.99" {
		t.Errorf("refund line = %q", got)
	}
	run.waitFor(t, `document.getElementById("category-detail") !== null`)
	if got := run.sortState(t); got != "ascending none none none" {
		t.Errorf("sort after a period change = %q", got)
	}
	run.evalString(t, `(document.querySelectorAll('#categories-list [role="option"]')[4].click(), "")`)
	run.waitFor(t, `document.getElementById("categories-detail-total")?.textContent === "-€89.99"`)
	if got := run.evalString(t, `[...document.querySelectorAll("#categories-detail tbody tr")].map(r => [...r.cells].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Dec 5, 2025 / "+run.evalString(t, `document.querySelector("#categories-detail tbody tr").cells[1].textContent`)+" / -€89.99 / Returned unopened" {
		t.Errorf("refund rows = %q", got)
	}

	// Sort resets after leaving and returning to a period.
	run.evalString(t, `(document.querySelector("#categories-detail thead th:nth-child(3) button").click(), "")`)
	run.waitFor(t, `document.querySelector("#categories-detail thead th:nth-child(3)").getAttribute("aria-sort") === "descending"`)
	run.selectValue(t, "period-select", "month:2025-11")
	run.waitFor(t, `document.getElementById("categories-summary")?.textContent.includes("Nov 2025")`)
	run.selectValue(t, "period-select", "month:2025-12")
	run.waitFor(t, `document.getElementById("categories-summary")?.textContent.includes("Dec 2025")`)
	run.waitFor(t, `document.getElementById("categories-detail-total")?.textContent === "-€89.99"`)
	if got := run.sortState(t); got != "ascending none none none" {
		t.Errorf("sort after leaving and returning to a period = %q", got)
	}

	// RON: the period resets to the default for RON. RON expenses in 2026-09 (latest RON
	// transaction 2026-10-08): Dining out 11388 + Groceries 25656 = 37,044 minor units.
	run.selectValue(t, "currency-select", "RON")
	run.waitFor(t, `document.getElementById("categories-summary")?.textContent.includes("RON")`)
	if got := run.text(t, "categories-summary"); got != "RON\u00a0370.44 spent in Sep 2026: RON\u00a0130.42 more than in Sep 2025" {
		t.Errorf("RON summary = %q", got)
	}
	if got := run.evalString(t, `document.getElementById("period-select").value`); got != "month:2026-09" {
		t.Errorf("RON period = %q", got)
	}
	run.waitFor(t, `document.querySelector("#categories-chart canvas") !== null`)
	run.hover(t, "categories-chart")

	// Last 12 months and this year so far, relative to the latest month with data (October 2026).
	run.selectValue(t, "period-select", "ytd")
	run.waitFor(t, `document.getElementById("categories-summary")?.textContent.includes("spent in Jan 2026 to Oct 2026")`)
	run.selectValue(t, "period-select", "last12")
	run.waitFor(t, `document.getElementById("categories-summary")?.textContent.includes("spent in Nov 2025 to Oct 2026")`)

	// iPad portrait: the detail opens in a side sheet and nothing scrolls horizontally.
	if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
		emulation.SetDeviceMetricsOverrideParams{Width: 768, Height: 1024, DeviceScaleFactor: 1}); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.querySelector("#categories-chart canvas").getBoundingClientRect().width <= 768`)
	canvas = run.canvasIn(t, "categories-chart")
	if canvas.Width <= 0 || canvas.Width > 768 || canvas.Height <= 0 {
		t.Errorf("768 px chart canvas = %+v", canvas)
	}
	overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](`document.documentElement.scrollWidth > 768`))
	if err != nil || overflow {
		t.Errorf("page scrolls horizontally at 768 px (err %v)", err)
	}
	run.hover(t, "categories-chart")

	run.noProblems(t)
}

func TestCategoriesYearOverYear(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "categories")
	run.waitFor(t, `document.getElementById("yoy-table") !== null`)

	// Sep 2026: compared with Sep 2025, 5 categories, Total 112655 vs 113042 (-387, rounds to 0% so no percent),
	// no Show all button.
	if got := run.text(t, "yoy-heading"); got != "Compared with Sep 2025" {
		t.Errorf("yoy-heading = %q, want Compared with Sep 2025", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#yoy-total > *")].map(c => c.textContent).join(" / ")`); got !=
		"Total / €1,126.55 / €1,130.42 / €3.87 less" {
		t.Errorf("yoy-total = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelectorAll("#yoy-table tbody tr[data-category-id]").length)`); got != "5" {
		t.Errorf("Sep 2026 yoy rows = %q, want 5", got)
	}
	if run.present(t, "yoy-show-all") {
		t.Errorf("#yoy-show-all should be absent in Sep 2026 (only 5 rows)")
	}

	// Screenshots of year over year in light and dark when LNWEB_SCREENSHOTS is set.
	run.evalString(t, `(document.getElementById("yoy").scrollIntoView(), "")`)
	run.screenshot(t, "yoy", "light")
	run.screenshot(t, "yoy", "dark")

	// Clicking a row in #yoy-table selects that category in #categories-list and opens #categories-detail.
	groceriesID := "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9"
	run.evalString(t, `(document.querySelector('#yoy-table tr[data-category-id="`+groceriesID+`"] button').click(), "")`)
	run.waitFor(t, `document.getElementById("categories-detail-total")?.textContent === "€145.36"`)
	if got := run.evalString(t, `document.querySelector('#categories-list [data-row-id="`+groceriesID+`"]')?.getAttribute("aria-selected") ?? ""`); got != "true" {
		t.Errorf("Groceries list row aria-selected = %q, want true", got)
	}

	// Jan 2026: 6 rows; 5 show initially, Show all reveals the sixth (Transport) and focuses its button.
	run.selectValue(t, "period-select", "month:2026-01")
	run.waitFor(t, `document.getElementById("categories-detail-total") !== null && document.getElementById("categories-detail-total").textContent !== "€145.36"`)
	run.waitFor(t, `document.getElementById("yoy-heading")?.textContent === "Compared with Jan 2025"`)
	run.waitFor(t, `document.getElementById("yoy-show-all") !== null`)
	if got := run.evalString(t, `String(document.querySelectorAll("#yoy-table tbody tr[data-category-id]").length)`); got != "5" {
		t.Errorf("Jan 2026 initial yoy rows = %q, want 5", got)
	}
	run.click(t, "yoy-show-all")
	run.waitFor(t, `document.querySelectorAll("#yoy-table tbody tr[data-category-id]").length === 6`)
	if run.present(t, "yoy-show-all") {
		t.Errorf("#yoy-show-all still present after expanding")
	}
	transportID := "CD35FB49-ABBA-43D8-A4BE-88A036DD8D62"
	if got := run.evalString(t, `document.activeElement?.closest("tr")?.dataset.categoryId ?? ""`); got != transportID {
		t.Errorf("focus after Show all = %q, want %q (6th row)", got, transportID)
	}

	// Clicking Uncategorized Expense (spent on only in Jan 2025, absent from Jan 2026 list) opens
	// #categories-detail with 0 rows and total €0.00, and selects no row in #categories-list (T8).
	uncatID := "D70604DE-89C7-4500-8CB8-5A2552658A89"
	run.evalString(t, `(document.querySelector('#yoy-table tr[data-category-id="`+uncatID+`"] button').click(), "")`)
	run.waitFor(t, `document.getElementById("categories-detail-total")?.textContent === "€0.00"`)
	if got := run.evalString(t, `String(document.querySelectorAll("#categories-detail tbody tr").length)`); got != "0" {
		t.Errorf("Uncategorized Expense detail rows = %q, want 0", got)
	}
	if got := run.evalString(t, `String(document.querySelectorAll('#categories-list [aria-selected="true"]').length)`); got != "0" {
		t.Errorf("selected list rows for last-year-only category = %q, want 0", got)
	}

	// Year to date: #yoy-month-only shows (positive control: #categories-summary exists) and #yoy-table does not.
	run.selectValue(t, "period-select", "ytd")
	run.waitFor(t, `document.getElementById("yoy-month-only") !== null`)
	if !run.present(t, "categories-summary") {
		t.Errorf("#categories-summary missing on Year to date")
	}
	if run.present(t, "yoy-table") {
		t.Errorf("#yoy-table should be absent on Year to date")
	}

	run.noProblems(t)
}
