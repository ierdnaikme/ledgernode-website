package webtest

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

func TestPayeesView(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440) // the list beside the detail; TestPayeesListKeepsItsPlace covers the sheet
	run.openTab(t, "payees")
	run.waitFor(t, `document.getElementById("payees-summary") !== null`)

	// Default period is Sep 2026 (month:2026-09), matching payee-spending-eur-2026-09 (112,655).
	if got := run.evalString(t, `document.getElementById("period-select").value`); got != "month:2026-09" {
		t.Errorf("default period = %q, want month:2026-09", got)
	}
	if got := run.text(t, "payees-summary"); got != "€1,126.55 spent with 5 payees in Sep 2026" {
		t.Errorf("Sep 2026 summary = %q", got)
	}
	// Sep 2026 has no spending without a payee; positive control: #payees-summary exists above.
	if run.present(t, "payees-without") {
		t.Errorf("#payees-without should be absent in Sep 2026")
	}

	// The share bar names the five payees (Sep 2026 has no others and nothing without a payee).
	if got := run.evalString(t, `[...document.querySelectorAll("#payees-share .share-name")].map(e => e.textContent).join("|")`); got != "Casa Landlord|Supermarket Alfa|City Transit|Supermarket Beta|Cafe Luna" {
		t.Errorf("share bar parts = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelectorAll("#payees-share .share-part").length)`); got != "5" {
		t.Errorf("share bar draws %s parts, want 5", got)
	}

	// List row order equals payee-spending-eur-2026-09.
	wantIDs := "5B9C9222-A790-4709-9762-B489E3FF0088|" +
		"1B676976-85C5-4E10-AD95-8673FF4B024F|" +
		"46BBBEC5-149E-493F-8055-CB4230E0A62C|" +
		"9A57CCDB-423C-4FBD-B323-9CDE8F6FB68B|" +
		"E0C9739F-035F-499D-8A71-3ED6BCDDC589"
	if got := run.evalString(t, `[...document.querySelectorAll("#payees-list [role=option]")].map(r => r.dataset.rowId).join("|")`); got != wantIDs {
		t.Errorf("Sep 2026 row order = %q, want %q", got, wantIDs)
	}
	// Each row names its payments and the category the payee is usually paid under (P8); the
	// share of the period is in the share bar's legend above the list.
	wantRows := "Casa Landlord / 1 payment · Rent and utilities / €900.00|" +
		"Supermarket Alfa / 2 payments · Groceries / €108.27|" +
		"City Transit / 1 payment · Transport / €50.00|" +
		"Supermarket Beta / 1 payment · Groceries / €40.49|" +
		"Cafe Luna / 1 payment · Dining out / €27.79"
	if got := run.evalString(t, `[...document.querySelectorAll("#payees-list [role=option]")].map(r => [...r.querySelectorAll(".pr-name, .pr-meta, .pr-amount")].map(e => e.textContent).join(" / ")).join("|")`); got != wantRows {
		t.Errorf("Sep 2026 rows = %q", got)
	}
	// Every row has its initial avatar; the list card's footer counts the payees.
	if got := run.evalString(t, `[...document.querySelectorAll("#payees-list .avatar")].map(e => e.textContent).join("")`); got != "CSCSC" {
		t.Errorf("row avatars = %q", got)
	}
	if got := run.text(t, "payees-count"); got != "5 payees" {
		t.Errorf("payees count = %q", got)
	}
	// The search, sort and filters sit inside the list card, and the period in the header.
	if got := run.evalString(t, `String(document.querySelector(".ld-list-card .ld-list-head #payees-search") !== null && document.querySelector(".ld-list-card .ld-list-head #payees-filter-all") !== null && document.querySelector("#payees-view .card-head #period-select") !== null)`); got != "true" {
		t.Errorf("payees controls are not in the list card and header")
	}

	// Each row's change against Aug 2026: Casa Landlord €875 to €900 is within 5%, Supermarket Alfa
	// €94.11 to €108.27 is up 15%, Supermarket Beta €113.14 to €40.49 down 64%, and Cafe Luna had
	// nothing in August.
	if got := run.evalString(t, `[...document.querySelectorAll("#payees-list .change-chip")].map(e => e.textContent).join("|")`); got != "as usual|▲ 15%|as usual|▼ 64%|new" {
		t.Errorf("change chips = %q", got)
	}
	if got := run.evalString(t, `document.querySelector("#payees-list .change-chip")?.title ?? ""`); got != "Compared with Aug 1, 2026 to Aug 31, 2026" {
		t.Errorf("change chip title = %q", got)
	}

	// Paid every month (Jul to Sep 2026) leaves out Cafe Luna, paid every other month; nobody is new.
	run.click(t, "payees-filter-everyMonth")
	run.waitFor(t, `document.querySelectorAll("#payees-list [role=option]").length === 4`)
	if run.evalString(t, `String(document.querySelector('#payees-list [data-row-id="E0C9739F-035F-499D-8A71-3ED6BCDDC589"]') === null)`) != "true" {
		t.Errorf("Cafe Luna is listed as paid every month")
	}
	if got := run.evalString(t, `document.querySelector("#payees-filter-everyMonth .list-filter-count").textContent`); got != "4" {
		t.Errorf("every-month filter = %q", got)
	}
	run.click(t, "payees-filter-new")
	run.waitFor(t, `document.getElementById("payees-no-match") !== null`)
	run.click(t, "payees-filter-all")
	run.waitFor(t, `document.querySelectorAll("#payees-list [role=option]").length === 5`)

	// Nothing is picked yet: the hint shows beside the list.
	if !run.present(t, "payees-detail-hint") {
		t.Errorf("#payees-detail-hint missing before a payee is picked")
	}

	// Sort by name, then by payments; back to amount restores the report's order.
	run.selectValue(t, "payees-sort", "name")
	if got := run.evalString(t, `[...document.querySelectorAll("#payees-list .pr-name")].map(e => e.textContent).join("|")`); got != "Cafe Luna|Casa Landlord|City Transit|Supermarket Alfa|Supermarket Beta" {
		t.Errorf("rows sorted by name = %q", got)
	}
	run.selectValue(t, "payees-sort", "payments")
	if got := run.evalString(t, `document.querySelector("#payees-list .pr-name")?.textContent ?? ""`); got != "Supermarket Alfa" {
		t.Errorf("first row sorted by payments = %q, want Supermarket Alfa", got)
	}
	run.selectValue(t, "payees-sort", "change")
	if got := run.evalString(t, `[...document.querySelectorAll("#payees-list .pr-name")].map(e => e.textContent).join("|")`); got != "Cafe Luna|Casa Landlord|Supermarket Alfa|City Transit|Supermarket Beta" {
		t.Errorf("rows sorted by change = %q", got)
	}
	run.selectValue(t, "payees-sort", "amount")
	if got := run.evalString(t, `[...document.querySelectorAll("#payees-list [role=option]")].map(r => r.dataset.rowId).join("|")`); got != wantIDs {
		t.Errorf("rows sorted by amount = %q, want %q", got, wantIDs)
	}

	// Screenshots of Payees in light and dark when LNWEB_SCREENSHOTS is set.
	run.evalString(t, `(window.scrollTo(0, 0), "")`)
	run.screenshot(t, "payees", "light")
	run.screenshot(t, "payees", "dark")

	// Search narrows the list to one row: Supermarket Alfa present, Casa Landlord absent.
	run.setInput(t, "payees-search", "alfa")
	run.waitFor(t, `document.querySelectorAll("#payees-list [role=option]").length === 1`)
	if got := run.text(t, "payees-count"); got != "1 of 5 payees" {
		t.Errorf("payees count after search = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelector('#payees-list [data-row-id="1B676976-85C5-4E10-AD95-8673FF4B024F"]') !== null)`); got != "true" {
		t.Errorf("Supermarket Alfa row missing after search")
	}
	if got := run.evalString(t, `String(document.querySelector('#payees-list [data-row-id="5B9C9222-A790-4709-9762-B489E3FF0088"]') === null)`); got != "true" {
		t.Errorf("Casa Landlord row still present after search")
	}
	run.setInput(t, "payees-search", "")
	run.waitFor(t, `document.querySelectorAll("#payees-list [role=option]").length === 5`)

	// Clicking a row selects it, puts the payee in the address (its id only, T14) and opens
	// #payee-detail beside the list with the four figures matching
	// payee-history-supermarket-alfa-eur-2026-09.
	run.js(t, `document.querySelector('#payees-list [data-row-id="1B676976-85C5-4E10-AD95-8673FF4B024F"]').click()`)
	run.waitFor(t, `document.querySelector('#payees-list [data-row-id="1B676976-85C5-4E10-AD95-8673FF4B024F"]')?.getAttribute("aria-selected") === "true"`)
	if got := run.evalString(t, `location.hash`); got != "#/payees?payee=1B676976-85C5-4E10-AD95-8673FF4B024F" {
		t.Errorf("address after picking = %q", got)
	}
	run.waitFor(t, `document.querySelector("#payees-detail #payee-detail") !== null`)
	run.waitFor(t, `document.getElementById("payee-transactions-all") !== null`)

	// The detail's header: the payee, its usual category and the every-month mark (RD9 wording).
	if got := run.text(t, "payee-detail-heading"); got != "Supermarket Alfa" {
		t.Errorf("payee detail heading = %q", got)
	}
	if got := run.text(t, "payee-detail-about"); got != "Usually Groceries · paid every month" {
		t.Errorf("payee detail about = %q", got)
	}
	if got := run.text(t, "payee-month"); got != "€108.27" {
		t.Errorf("payee-month = %q, want €108.27", got)
	}
	if got := run.text(t, "payee-ytd"); got != "€708.46" {
		t.Errorf("payee-ytd = %q, want €708.46", got)
	}
	if got := run.text(t, "payee-twelve"); got != "€920.42" {
		t.Errorf("payee-twelve = %q, want €920.42", got)
	}
	if got := run.text(t, "payee-average"); got != "€76.70" {
		t.Errorf("payee-average = %q, want €76.70", got)
	}
	if run.present(t, "payee-average-note") {
		t.Errorf("#payee-average-note should be absent when all 12 months count")
	}

	// #payee-bars has a non-empty canvas.
	run.waitFor(t, `document.querySelector("#payee-bars canvas") !== null`)
	bars := run.canvasIn(t, "payee-bars")
	if bars.Count < 1 || bars.Width <= 0 || bars.Height <= 0 {
		t.Errorf("payee bars canvas = %+v", bars)
	}
	time.Sleep(1200 * time.Millisecond) // bar entry animation before screenshot/hover
	run.hover(t, "payee-bars")

	// Latest payments (P8): the newest five of the twelve months' 13, newest first; the 2026-09-12
	// split row reads "Split". The link names all 13 (the 12-month figure, €920.42, above).
	if got := run.evalString(t, `[...document.querySelectorAll("#payee-transactions tbody tr")].map(r => [...r.cells].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Sep 12, 2026 / Split / €11.10|Sep 6, 2026 / Groceries / €97.17|Aug 10, 2026 / Groceries / €94.11|Jul 11, 2026 / Groceries / €98.97|Jun 7, 2026 / Groceries / €35.11" {
		t.Errorf("latest payments = %q", got)
	}
	if got := run.text(t, "payee-transactions-all"); got != "All 13 payments in Transactions" {
		t.Errorf("all payments link = %q", got)
	}

	// Screenshots of Payee detail in light and dark when LNWEB_SCREENSHOTS is set.
	run.screenshot(t, "payee-detail", "light")
	run.screenshot(t, "payee-detail", "dark")

	// See transactions opens Transactions filtered to the payee, the twelve months and the currency;
	// Back returns to the payee.
	run.click(t, "payee-detail-see")
	run.waitFor(t, `location.hash === "#/transactions" && document.getElementById("transactions-chips") !== null`)
	if got := run.evalString(t, `[...document.querySelectorAll("#transactions-chips .chip .chip-text")].map(s => s.textContent).join("|")`); got != "Payee is one of Supermarket Alfa|Date is between Oct 1, 2025 and Sep 30, 2026|Currency is EUR" {
		t.Errorf("transactions filters from the payee = %q", got)
	}
	run.js(t, `history.back()`)
	run.waitFor(t, `location.hash === "#/payees?payee=1B676976-85C5-4E10-AD95-8673FF4B024F" && document.getElementById("payee-transactions-all") !== null`)

	// A search that hides the selected payee's row keeps #payee-detail open.
	run.setInput(t, "payees-search", "casa")
	run.waitFor(t, `document.querySelector('#payees-list [data-row-id="1B676976-85C5-4E10-AD95-8673FF4B024F"]') === null`)
	if !run.present(t, "payee-detail") {
		t.Errorf("#payee-detail disappeared when search hid the selected row")
	}
	run.setInput(t, "payees-search", "")
	run.waitFor(t, `document.querySelectorAll("#payees-list [role=option]").length === 5`)

	// Changing the period keeps the pick, which lives in the address (RD5, T7): the detail follows
	// the new period's last month. Year to date (2026-01-01 to 2026-11-01) matches
	// payee-spending-eur-2026-01-to-2026-11 (1,143,894) with Without a payee: €33.28.
	run.selectValue(t, "period-select", "ytd")
	run.waitFor(t, `document.getElementById("payees-without") !== null`)
	run.waitFor(t, `document.getElementById("payee-bars")?.getAttribute("aria-label") === "Net spending at Supermarket Alfa per month in EUR, Nov 2025 to Oct 2026, bars"`)
	if got := run.evalString(t, `location.hash`); got != "#/payees?payee=1B676976-85C5-4E10-AD95-8673FF4B024F" {
		t.Errorf("address after a period change = %q", got)
	}
	if got := run.text(t, "payees-summary"); got != "€11,438.94 spent with 7 payees in Jan 2026 to Oct 2026" {
		t.Errorf("YTD summary = %q", got)
	}
	if got := run.text(t, "payees-without"); got != "Without a payee: €33.28" {
		t.Errorf("YTD without payee = %q", got)
	}

	run.noProblems(t)
}

// TestPayeesAndYearOverYearLayoutsAndAccessibility checks the new Payees, Payee detail and
// Year over year surfaces at 1440, 1180, 820 and 600 px wide on mirror-1.3.json (all eleven tabs,
// including Needs review), and verifies accessible names on charts, buttons, search and tables.
func TestPayeesAndYearOverYearLayoutsAndAccessibility(t *testing.T) {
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
	run.waitFor(t, `document.querySelectorAll('[role="tab"]').length === 11`)

	checkWidth := func(width int64, context string, canvasSelectors ...string) {
		t.Helper()
		if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
			emulation.SetDeviceMetricsOverrideParams{Width: width, Height: 1024, DeviceScaleFactor: 1}); err != nil {
			t.Fatal(err)
		}
		run.waitFor(t, fmt.Sprintf(`window.innerWidth === %d`, width))
		for _, sel := range canvasSelectors {
			run.waitFor(t, fmt.Sprintf(`(() => {
				const canvas = document.querySelector(%q);
				const host = canvas?.closest(".chart");
				return canvas !== null && host !== null &&
					canvas.getBoundingClientRect().width <= host.clientWidth + 1 &&
					canvas.getBoundingClientRect().right <= %d + 1;
			})()`, sel, width))
		}
		overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](fmt.Sprintf(`document.documentElement.scrollWidth > %d`, width)))
		if err != nil || overflow {
			scrollWidth := run.evalInt(t, `document.documentElement.scrollWidth`)
			t.Errorf("%s at %d px: horizontal overflow (scrollWidth=%d, err=%v)", context, width, scrollWidth, err)
		}
		tabOverflow := run.evalString(t, fmt.Sprintf(`[...document.querySelectorAll('[role="tab"]')].filter(el => el.getBoundingClientRect().right > %d + 1).map(el => el.id).join(",")`, width))
		if tabOverflow != "" {
			t.Errorf("%s at %d px: tabs overflow viewport: %s", context, width, tabOverflow)
		}
	}

	// Payees + Payee detail.
	run.openTab(t, "payees")
	run.waitFor(t, `document.getElementById("payees-summary") !== null`)
	run.js(t, `document.querySelector('#payees-list [data-row-id="1B676976-85C5-4E10-AD95-8673FF4B024F"]').click()`)
	run.waitFor(t, `document.getElementById("payee-transactions-all") !== null`)
	run.waitFor(t, `document.querySelector("#payee-bars canvas") !== null`)

	// Accessible names on Payees and Payee detail.
	if got := run.evalString(t, `document.querySelector("#payees-share .share-bar")?.getAttribute("aria-label") ?? ""`); got != "Share of spending in EUR by payee, Sep 2026: Casa Landlord 80%, Supermarket Alfa 10%, City Transit 4%, Supermarket Beta 4%, Cafe Luna 2%" {
		t.Errorf("payees-share aria-label = %q", got)
	}
	if got := run.evalString(t, `document.querySelector("#payees-view .list-filter")?.getAttribute("aria-label") ?? ""`); got != "Show" {
		t.Errorf("payees filter group name = %q", got)
	}
	if got := run.evalString(t, `document.getElementById("payee-bars")?.getAttribute("aria-label") ?? ""`); got != "Net spending at Supermarket Alfa per month in EUR, Oct 2025 to Sep 2026, bars" {
		t.Errorf("payee-bars aria-label = %q", got)
	}
	if got := run.evalString(t, `document.querySelector('label[for="payees-search"]')?.textContent ?? ""`); got != "Search payees" {
		t.Errorf("payees-search label = %q", got)
	}
	if got := run.evalString(t, `document.getElementById("payees-list")?.getAttribute("aria-label") ?? ""`); got != "Payees in this period" {
		t.Errorf("payees-list aria-label = %q", got)
	}
	if got := run.evalString(t, `document.querySelector('label[for="payees-sort"]')?.textContent ?? ""`); got != "Sort by" {
		t.Errorf("payees-sort label = %q", got)
	}
	if got := run.evalString(t, `document.querySelector("#payee-transactions caption")?.textContent ?? ""`); got != "Latest payments" {
		t.Errorf("payee-transactions caption = %q", got)
	}
	if got := run.evalString(t, `String([...document.querySelectorAll("#payee-transactions thead th")].every(th => th.getAttribute("scope") === "col"))`); got != "true" {
		t.Errorf("payee-transactions missing scope=col on thead th")
	}

	for _, width := range []int64{1440, 1180, 820, 600} {
		checkWidth(width, "payees+detail", "#payee-bars canvas")
		if width == 820 || width == 600 {
			run.evalString(t, `(window.scrollTo(0, 0), "")`)
			run.screenshot(t, fmt.Sprintf("payees-detail-%d", width), "light")
			run.screenshot(t, fmt.Sprintf("payees-detail-%d", width), "dark")
		}
	}

	// Categories + Year over year. The side sheet, open since 820 px, is modal: close it first.
	run.js(t, `document.querySelector('#payees-sheet .ld-sheet-head button')?.click()`)
	run.waitFor(t, `document.getElementById("payees-sheet") === null`)
	run.click(t, "tab-categories")
	run.waitFor(t, `document.getElementById("yoy-table") !== null`)

	// Accessible names on Year over year.
	if got := run.evalString(t, `document.getElementById("yoy-table")?.getAttribute("aria-labelledby") ?? ""`); got != "yoy-heading" {
		t.Errorf("yoy-table aria-labelledby = %q", got)
	}
	if got := run.evalString(t, `String([...document.querySelectorAll("#yoy-table thead th")].every(th => th.getAttribute("scope") === "col"))`); got != "true" {
		t.Errorf("yoy-table missing scope=col on thead th")
	}
	if got := run.evalString(t, `String(document.querySelector("#yoy-total th")?.getAttribute("scope") === "row")`); got != "true" {
		t.Errorf("yoy-total missing scope=row on th")
	}

	for _, width := range []int64{1440, 1180, 820, 600} {
		checkWidth(width, "categories+yoy", "#categories-chart canvas")
		if width == 820 || width == 600 {
			run.evalString(t, `(window.scrollTo(0, 0), "")`)
			run.screenshot(t, fmt.Sprintf("yoy-%d", width), "light")
			run.screenshot(t, fmt.Sprintf("yoy-%d", width), "dark")
		}
	}

	run.noProblems(t)
}

// TestPayeesListKeepsItsPlace picks a payee near the bottom of a list that scrolls in its own box
// : the list keeps its scroll position, the page does not move, and the detail
// is in view, beside the list at 1440 px and in the side sheet at 820 px.
func TestPayeesListKeepsItsPlace(t *testing.T) {
	// The fixture has seven payees, too few to scroll the list: give twenty copies of an expense (a
	// RON one, April 2026) a payee each.
	s, run := shared(t)
	content := mirrorContentFrom(t, "mirror-1.1.json", 20, func(content map[string]any) {
		tables := content["tables"].(map[string]any)
		payees := tables["payees"].([]any)
		model := payees[0].(map[string]any)
		for _, row := range tables["transactions"].([]any) {
			tx := row.(map[string]any)
			id, _ := tx["id"].(string)
			if !strings.HasPrefix(id, "FFFFFFFF-") {
				continue
			}
			payee := map[string]any{}
			for k, v := range model {
				payee[k] = v
			}
			payee["id"] = "DDDDDDDD" + strings.TrimPrefix(id, "FFFFFFFF")
			payee["name"] = "Extra payee " + id[len(id)-2:]
			payee["normalized_name"] = "extra payee " + id[len(id)-2:]
			payees = append(payees, payee)
			tx["payee_id"] = payee["id"]
		}
		tables["payees"] = payees
	})
	version, _, err := s.phone.Publish(t.Context(), content, 1)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.viewport(t, 1440, 640)
	run.waitFor(t, `window.innerWidth === 1440`)
	run.openTab(t, "payees")
	run.waitFor(t, `document.getElementById("payees-summary") !== null`)
	run.selectValue(t, "currency-select", "RON")
	defer run.selectValue(t, "currency-select", "EUR")
	run.waitFor(t, `document.getElementById("payees-summary")?.textContent.includes("RON")`)
	run.selectValue(t, "period-select", "last12")
	run.waitFor(t, `document.querySelectorAll("#payees-list [role=option]").length > 20`)

	// Scrolls the list to its end and clicks its last row; returns the list's scroll position, the
	// page's, and the row's id.
	pickLast := func(width int64) (int, int, string) {
		t.Helper()
		run.waitFor(t, `document.getElementById("payees-list") !== null`)
		run.waitFor(t, `(() => { const l = document.getElementById("payees-list"); return l !== null && l.scrollHeight > l.clientHeight + 40; })()`)
		// The owner scrolls the page to the list (the chart sits above it), then the list to its end.
		run.js(t, `(() => { const l = document.getElementById("payees-list"); l.scrollIntoView({ block: "start" }); l.scrollTop = l.scrollHeight; })()`)
		listTop := run.evalInt(t, `Math.round(document.getElementById("payees-list").scrollTop)`)
		pageTop := run.evalInt(t, `Math.round(window.scrollY)`)
		if listTop == 0 {
			t.Fatalf("at %d px the list did not scroll", width)
		}
		id := run.evalString(t, `[...document.querySelectorAll("#payees-list [role=option]")].at(-1).dataset.rowId`)
		run.js(t, `[...document.querySelectorAll("#payees-list [role=option]")].at(-1).click()`)
		run.waitFor(t, fmt.Sprintf(`document.querySelector('#payees-list [data-row-id=%q]')?.getAttribute("aria-selected") === "true"`, id))
		run.waitFor(t, `document.getElementById("payee-transactions-all") !== null`)

		return listTop, pageTop, id
	}
	inView := `(() => {
		const r = document.getElementById("payee-detail").getBoundingClientRect();
		return r.top >= 0 && r.top < window.innerHeight && r.bottom > 0;
	})()`

	// 1440: the detail beside the list.
	listTop, pageTop, _ := pickLast(1440)
	if !run.present(t, "payees-detail") || run.present(t, "payees-sheet") {
		t.Errorf("at 1440 px the detail is not beside the list")
	}
	if got := run.evalInt(t, `Math.round(document.getElementById("payees-list").scrollTop)`); got != listTop {
		t.Errorf("at 1440 px the list scrolled from %d to %d", listTop, got)
	}
	if got := run.evalInt(t, `Math.round(window.scrollY)`); got != pageTop {
		t.Errorf("at 1440 px the page scrolled from %d to %d", pageTop, got)
	}
	if run.evalString(t, `String(`+inView+`)`) != "true" {
		t.Errorf("at 1440 px the detail is out of view: %s", run.evalString(t, `JSON.stringify(document.getElementById("payee-detail").getBoundingClientRect())`))
	}

	// 820: the list takes the width and the detail opens in the side sheet; closing it returns to
	// the row, with the list where it was.
	run.js(t, `history.back()`)
	run.waitFor(t, `document.getElementById("payees-detail-hint") !== null`)
	run.viewport(t, 820, 640)
	run.waitFor(t, `window.innerWidth === 820 && document.getElementById("payees-detail") === null`)
	listTop, _, id := pickLast(820)
	run.waitFor(t, `document.querySelector("#payees-sheet #payee-detail") !== null`)
	if run.evalString(t, `String(`+inView+`)`) != "true" {
		t.Errorf("at 820 px the detail is out of view: %s", run.evalString(t, `JSON.stringify(document.getElementById("payee-detail").getBoundingClientRect())`))
	}
	run.js(t, `document.querySelector('#payees-sheet .ld-sheet-head button').click()`)
	run.waitFor(t, `document.getElementById("payees-sheet") === null`)
	run.waitFor(t, fmt.Sprintf(`document.activeElement?.dataset?.rowId === %q`, id))
	if got := run.evalInt(t, `Math.round(document.getElementById("payees-list").scrollTop)`); got != listTop {
		t.Errorf("at 820 px the list scrolled from %d to %d", listTop, got)
	}

	run.noProblems(t)
}
