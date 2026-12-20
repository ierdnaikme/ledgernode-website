package webtest

import (
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

func TestMoneyFlowView(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "flow")
	run.waitFor(t, `document.getElementById("flow-summary") !== null`)

	// Default period: September 2026 (see categories_test.go). From snapshot.json, EUR: income is
	// Salary 280,000 on 2026-09-25; spending 5000 + 90000 + 14536 + 2779 + 340 = 112,655;
	// not spent 280,000 - 112,655 = 167,345 minor units.
	if got := run.evalString(t, `document.getElementById("period-select").value`); got != "month:2026-09" {
		t.Errorf("default period = %q", got)
	}
	if got := run.text(t, "flow-summary"); got != "Income €2,800.00, spending €1,126.55, not spent €1,673.45" {
		t.Errorf("EUR summary = %q", got)
	}
	// P9: the heading and the period sit in the header row; the summary sentence stays for screen
	// readers only (the four figures show it), and the per-€100 bar comes after the Sankey and its list.
	if got := run.text(t, "flow-heading"); got != "Where the money went" {
		t.Errorf("flow heading = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelector("#flow-view .card-head #period-select") !== null && document.getElementById("flow-summary").classList.contains("visually-hidden"))`); got != "true" {
		t.Errorf("flow header or hidden summary missing")
	}
	if got := run.evalString(t, `String(Boolean(document.querySelector(".flow-body").compareDocumentPosition(document.getElementById("flow-per-hundred")) & Node.DOCUMENT_POSITION_FOLLOWING))`); got != "true" {
		t.Errorf("the per-100 bar is not below the Sankey")
	}
	if got := run.text(t, "flow-caption"); got != "Pick a category in the list to follow its money. Transfers between your own accounts are left out." {
		t.Errorf("flow caption = %q", got)
	}
	// Four figures (R29, P9): came in (green), spent (rose), not spent, and the biggest single
	// outflow by name (Rent and utilities €900.00, 32% of €2,800.00).
	if got := run.evalString(t, `[...document.querySelectorAll("#flow-figures .figure-tile")].map(e => [...e.children].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Came in / €2,800.00 / 1 source|Spent / €1,126.55 / 40% of what came in|Not spent / €1,673.45 / 60%, still in your accounts|Biggest single outflow / Rent and utilities / €900.00 · 32% of what came in" {
		t.Errorf("EUR flow figures = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#flow-figures .figure-tile")].slice(0, 2).map(e => e.className).join("|")`); got != "figure-tile tinted hue-ok|figure-tile tinted hue-rose" {
		t.Errorf("came in / spent tile tints = %q", got)
	}
	// Where it went: each outflow with its share of income; one plain income source needs no
	// "Where it came from" list.
	if got := run.evalString(t, `[...document.querySelectorAll("#flow-list button.flow-item")].map(b => b.querySelector(".fi-name").textContent + " " + b.querySelector(".fi-share").textContent).join("|")`); got !=
		"Rent and utilities 32% of income|Groceries 5% of income|Transport 2% of income|Dining out 1% of income|Household 0% of income|Not spent 60% of income" {
		t.Errorf("flow list = %q", got)
	}
	if run.present(t, "flow-inflows") {
		t.Errorf("#flow-inflows shown for a single income source")
	}
	// Per-€100 bar parts sum to exactly 100 (R29).
	if got := run.evalString(t, `String([...document.querySelectorAll("#flow-per-hundred li[data-units]")].reduce((sum, e) => sum + Number(e.dataset.units), 0))`); got != "100" {
		t.Errorf("per-100 units sum = %q, want 100", got)
	}
	run.waitFor(t, `document.querySelector("#flow-chart canvas") !== null`)
	canvas := run.canvasIn(t, "flow-chart")
	if canvas.Count < 1 || canvas.Width <= 0 || canvas.Height <= 0 {
		t.Errorf("chart canvas = %+v", canvas)
	}
	time.Sleep(1500 * time.Millisecond) // the entry animation
	run.hover(t, "flow-chart")
	run.screenshot(t, "flow", "light")
	run.screenshot(t, "flow", "dark")

	// Picking an item in the list highlights its flow (rebuilds the Sankey option, RD8) and shows
	// its top payees. Pick Groceries (the second outflow row).
	before := run.canvasPixels(t, "flow-chart")
	run.js(t, `document.querySelectorAll("#flow-list button.flow-item")[1].click()`)
	run.waitFor(t, `document.querySelectorAll("#flow-list button.flow-item")[1].getAttribute("aria-pressed") === "true" && document.querySelectorAll("#flow-picked-payees li").length > 0`)
	time.Sleep(1200 * time.Millisecond)
	if after := run.canvasPixels(t, "flow-chart"); after == before {
		t.Errorf("the Sankey did not redraw after picking a flow")
	}
	if got := run.evalString(t, `String(document.querySelectorAll("#flow-picked-payees li").length <= 3)`); got != "true" {
		t.Errorf("picked flow shows more than 3 payees")
	}
	// The picked inset: its amount, its share, and a link to the category in Categories.
	if got := run.text(t, "flow-picked-heading"); got != "Groceries: €145.36" {
		t.Errorf("picked heading = %q", got)
	}
	if got := run.text(t, "flow-picked-line"); got != "5% of what came in. Most of it went to:" {
		t.Errorf("picked line = %q", got)
	}
	if got := run.evalString(t, `document.getElementById("flow-picked-open")?.getAttribute("href") ?? ""`); !strings.HasPrefix(got, "#/categories?category=") {
		t.Errorf("open in Categories link = %q", got)
	}
	if got := run.text(t, "flow-picked-open"); got != "Open Groceries in Categories" {
		t.Errorf("open in Categories text = %q", got)
	}
	run.screenshot(t, "flow-picked", "light")
	run.screenshot(t, "flow-picked", "dark")
	// Clicking again clears the pick.
	run.js(t, `document.querySelectorAll("#flow-list button.flow-item")[1].click()`)
	run.waitFor(t, `document.getElementById("flow-picked") === null`)

	// March 2025 has a €500.00 transfer out of spending accounts (shown only when non-zero).
	if run.present(t, "flow-transfers") {
		t.Errorf("#flow-transfers should be absent in Sep 2026")
	}
	run.selectValue(t, "period-select", "month:2025-03")
	run.waitFor(t, `document.getElementById("flow-transfers") !== null`)
	if got := run.evalString(t, `String(document.getElementById("flow-caption").contains(document.getElementById("flow-transfers")))`); got != "true" {
		t.Errorf("the transfers note is not in the caption under the Sankey")
	}
	if got := run.text(t, "flow-transfers"); got != "€500.00 transferred out of spending accounts." {
		t.Errorf("Mar 2025 transfers note = %q", got)
	}

	// December 2025: income 270,000; spending 106,466 net, so not spent 270,000 - 106,466 = 163,534.
	// Household's net is -8999 (a refund): the chart draws it as a source, "Refunds: Household", so
	// the drawn Not spent (270,000 + 8,999 - 115,465 = 163,534) is the summary's figure.
	run.selectValue(t, "period-select", "month:2025-12")
	run.waitFor(t, `document.getElementById("flow-summary")?.textContent.includes("€2,700.00")`)
	if got := run.text(t, "flow-summary"); got != "Income €2,700.00, spending €1,064.66, not spent €1,635.34" {
		t.Errorf("Dec 2025 summary = %q", got)
	}
	if run.evalString(t, `document.getElementById("flow-refunds") === null ? "none" : "shown"`) != "none" {
		t.Errorf("Money flow still lists refunds below the chart")
	}
	// A refund source is an inflow beside the salary, so "Where it came from" lists both.
	if got := run.evalString(t, `[...document.querySelectorAll("#flow-inflows .fi-name")].map(e => e.textContent).join("|")`); got != "Salary|Refunds: Household" {
		t.Errorf("Dec 2025 inflows = %q", got)
	}
	run.waitFor(t, `document.querySelector("#flow-chart canvas") !== null`)
	run.hover(t, "flow-chart")
	run.screenshot(t, "flow-refund", "light")

	// RON, default period September 2026: no RON income at all, spending 11388 + 25656 = 37,044, so
	// all of it comes from savings.
	run.selectValue(t, "currency-select", "RON")
	run.waitFor(t, `document.getElementById("flow-summary")?.textContent.includes("RON")`)
	if got := run.text(t, "flow-summary"); got != "Income RON 0.00, spending RON 370.44, from savings RON 370.44" {
		t.Errorf("RON summary = %q", got)
	}
	run.waitFor(t, `document.querySelector("#flow-chart canvas") !== null`)
	run.hover(t, "flow-chart")

	// RON, last 12 months (Nov 2025 to Oct 2026): income 75982 + 75588 + 60978 + 67598 = 280,146;
	// spending 15575 + 19284 + 23071 + 29313 + 35225 + 14274 + 35962 + 31540 + 36163 + 20905
	// + 37044 + 11178 = 309,534; from savings 29,388.
	run.selectValue(t, "period-select", "last12")
	run.waitFor(t, `document.getElementById("flow-summary")?.textContent.includes("2,801.46")`)
	if got := run.text(t, "flow-summary"); got != "Income RON 2,801.46, spending RON 3,095.34, from savings RON 293.88" {
		t.Errorf("RON last 12 months summary = %q", got)
	}
	// RON August 2026 is a surplus: income 67,598, spending 20,905, not spent 46,693.
	run.selectValue(t, "period-select", "month:2026-08")
	run.waitFor(t, `document.getElementById("flow-summary")?.textContent.includes("not spent")`)
	if got := run.text(t, "flow-summary"); got != "Income RON 675.98, spending RON 209.05, not spent RON 466.93" {
		t.Errorf("RON Aug 2026 summary = %q", got)
	}

	// iPad portrait.
	if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
		emulation.SetDeviceMetricsOverrideParams{Width: 768, Height: 1024, DeviceScaleFactor: 1}); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.querySelector("#flow-chart canvas").getBoundingClientRect().width <= 768`)
	canvas = run.canvasIn(t, "flow-chart")
	if canvas.Width <= 0 || canvas.Width > 768 || canvas.Height <= 0 {
		t.Errorf("768 px chart canvas = %+v", canvas)
	}
	overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](`document.documentElement.scrollWidth > 768`))
	if err != nil || overflow {
		t.Errorf("page scrolls horizontally at 768 px (err %v)", err)
	}
	run.hover(t, "flow-chart")
	run.screenshot(t, "flow-768", "light")

	run.noProblems(t)
}
