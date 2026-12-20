package webtest

import (
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/chromedp"
)

// canvasPixels returns the chart canvas as a data URL, to see whether a drawing changed.
func (r *appRun) canvasPixels(t *testing.T, containerID string) string {
	t.Helper()
	data, err := chromedp.Run(r.ctx, chromedp.Evaluate[string](
		`document.querySelector("#`+containerID+` canvas").toDataURL()`))
	if err != nil {
		t.Fatal(err)
	}

	return data
}

func (r *appRun) mouse(t *testing.T, params input.DispatchMouseEventParams) {
	t.Helper()
	if _, err := chromedp.Call(r.ctx, input.DispatchMouseEvent, params); err != nil {
		t.Fatal(err)
	}
}

func TestSpendingView(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "spending")
	run.waitFor(t, `document.getElementById("spending-summary") !== null`)

	// The default range is the last 12 months with data, Nov 2025 to Oct 2026 (R23). The whole
	// history (Sep 2024 to Oct 2026, EUR 2,895,921 minor units) is the 24M range plus two months.
	if got := run.text(t, "spending-summary"); got != "Total spending, Nov 2025 to Oct 2026: €13,656.25" {
		t.Errorf("EUR 12M summary = %q", got)
	}
	// Every month is whole (the fixture ends before today, T3): the average is over all twelve.
	if got := run.evalString(t, `[...document.querySelectorAll("#spending-figures .figure-tile")].map(e => [...e.children].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Spent, last 12 months / €13,656.25 / Nov 2025 to Oct 2026|Average month / €1,138.02 / Over 12 whole months|Biggest month / €1,196.33 / Oct 2026|Smallest month / €1,062.58 / Jun 2026" {
		t.Errorf("EUR 12M figures = %q", got)
	}
	run.waitFor(t, `document.querySelector("#spending-chart canvas") !== null`)
	canvas := run.canvasIn(t, "spending-chart")
	if canvas.Count < 1 || canvas.Width <= 0 || canvas.Height <= 0 {
		t.Errorf("chart canvas = %+v", canvas)
	}
	// Without a pick, the latest month shows beside the chart.
	if got := run.evalString(t, `document.getElementById("spending-month")?.dataset.month + "/" + document.getElementById("spending-month")?.dataset.picked`); got != "2026-10/false" {
		t.Errorf("default month = %q", got)
	}
	time.Sleep(1500 * time.Millisecond) // the bars' entry animation
	run.screenshot(t, "spending", "light")
	run.screenshot(t, "spending", "dark")
	run.checkPickedBands(t, "spending", "spending-chart", "spending-month")

	// The range switch replaces the address entry and changes the window.
	run.click(t, "spending-range-24m")
	run.waitFor(t, `location.hash === "#/spending?range=24m" && document.getElementById("spending-summary").textContent.includes("Nov 2024")`)
	if got := run.text(t, "spending-summary"); got != "Total spending, Nov 2024 to Oct 2026: €26,810.40" {
		t.Errorf("EUR 24M summary = %q", got)
	}
	run.click(t, "spending-range-6m")
	run.waitFor(t, `location.hash === "#/spending?range=6m" && document.getElementById("spending-summary").textContent.includes("May 2026")`)
	run.click(t, "spending-range-12m")
	run.waitFor(t, `location.hash === "#/spending" && document.getElementById("spending-summary").textContent.includes("Nov 2025")`)

	// A category chip hides its series: the chart redraws, the chip reads not pressed, and again.
	if _, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](
		`(document.getElementById("spending-chart").scrollIntoView({ block: "center" }), true)`)); err != nil {
		t.Fatal(err)
	}
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseMoved, X: 1, Y: 1})
	time.Sleep(1200 * time.Millisecond)
	before := run.canvasPixels(t, "spending-chart")
	run.js(t, `document.querySelector("#spending-chips .legend-chip").click()`)
	run.waitFor(t, `document.querySelector("#spending-chips .legend-chip").getAttribute("aria-pressed") === "false"`)
	time.Sleep(1200 * time.Millisecond)
	if after := run.canvasPixels(t, "spending-chart"); after == before {
		t.Errorf("the chart did not change after hiding a category")
	}
	run.js(t, `document.querySelector("#spending-chips .legend-chip").click()`)
	run.waitFor(t, `document.querySelector("#spending-chips .legend-chip").getAttribute("aria-pressed") === "true"`)
	time.Sleep(1200 * time.Millisecond)

	// A real click on the sixth bar (Apr 2026), halfway up the canvas, inside the rent stack: the month shows beside the chart, picked,
	// and the address carries it as a new entry.
	canvas = run.canvasIn(t, "spending-chart")
	plotLeft, plotRight := 72.0, 16.0
	x := canvas.X + plotLeft + 5.5*(canvas.Width-plotLeft-plotRight)/12
	y := canvas.Y + canvas.Height*0.5
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseMoved, X: x, Y: y})
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMousePressed, X: x, Y: y, Button: input.MouseButtonLeft, ClickCount: 1})
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseReleased, X: x, Y: y, Button: input.MouseButtonLeft, ClickCount: 1})
	run.mouse(t, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseMoved, X: 1, Y: 1})
	run.waitFor(t, `document.getElementById("spending-month")?.dataset.picked === "true"`)
	if got := run.evalString(t, `document.getElementById("spending-month").dataset.month`); got != "2026-04" {
		t.Errorf("clicked month = %q, want 2026-04", got)
	}
	if got := run.evalString(t, `location.hash`); got != "#/spending?month=2026-04" {
		t.Errorf("address after the click = %q", got)
	}
	if got := run.text(t, "spending-month-heading"); got != "Apr 2026" {
		t.Errorf("month heading = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelectorAll("#spending-month li").length > 0 && document.querySelectorAll("#spending-month .change-chip").length === document.querySelectorAll("#spending-month li").length)`); got != "true" {
		t.Errorf("the month lists no category or a row has no chip")
	}
	// Apr 2026 against each category's other eleven months: rent as usual, groceries up 10%, dining
	// out down 9%, and Uncategorized Expense new (no other month in the range).
	if got := run.text(t, "spending-month-total"); got != "€1,173.58" {
		t.Errorf("Apr 2026 total = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#spending-month li")].map(e => e.textContent).join("|")`); got !=
		"Rent and utilitiesas usual€875.00|Groceries▲ 10%€179.73|Transportas usual€50.00|Dining out▼ 9%€35.57|Uncategorized Expensenew€33.28" {
		t.Errorf("Apr 2026 rows = %q", got)
	}
	run.screenshot(t, "spending-month", "light")
	run.screenshot(t, "spending-month", "dark")
	// Back returns to the default month.
	run.js(t, `history.back()`)
	run.waitFor(t, `location.hash === "#/spending" && document.getElementById("spending-month")?.dataset.picked === "false"`)

	// Heat table (R24): last six months (May 2026 to Oct 2026), trend lines, totals matching the
	// bars (Jun 2026 €1,062.58, Oct 2026 €1,196.33), and picking a month outlines its column.
	run.waitFor(t, `document.getElementById("spending-heat-table") !== null`)
	if got := run.evalString(t, `[...document.querySelectorAll("#spending-heat-table thead th[data-month]")].map(e => e.dataset.month).join(",")`); got != "2026-05,2026-06,2026-07,2026-08,2026-09,2026-10" {
		t.Errorf("heat table months = %q", got)
	}
	if got := run.evalString(t, `document.querySelector('#spending-heat-total td[data-month="2026-06"]').textContent + "|" + document.querySelector('#spending-heat-total td[data-month="2026-10"]').textContent`); got != "€1,062.58|€1,196.33" {
		t.Errorf("heat table totals = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelectorAll("#spending-heat-table tbody tr").length > 0 && document.querySelectorAll("#spending-heat-table tbody svg.heat-spark polyline").length === document.querySelectorAll("#spending-heat-table tbody tr").length)`); got != "true" {
		t.Errorf("heat table missing trend lines")
	}
	// Clicking Jun 2026 in the heat table picks that month, outlines its column, and updates the month panel.
	run.js(t, `document.querySelector('#spending-heat-table thead th[data-month="2026-06"] button').click()`)
	run.waitFor(t, `location.hash === "#/spending?month=2026-06" && document.getElementById("spending-month")?.dataset.month === "2026-06"`)
	if got := run.evalString(t, `String(document.querySelectorAll('#spending-heat-table [data-month="2026-06"][data-picked="true"]').length === document.querySelectorAll("#spending-heat-table tr").length)`); got != "true" {
		t.Errorf("picked heat table column is not outlined across every row")
	}
	run.js(t, `history.back()`)
	run.waitFor(t, `location.hash === "#/spending" && document.querySelectorAll('#spending-heat-table [data-picked="true"]').length === 0`)

	// RON.
	if _, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](`(() => { const s = document.getElementById("currency-select");
		s.value = "RON"; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`)); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("spending-summary")?.textContent.includes("RON")`)
	// Chrome puts a no-break space after the currency code.
	if got := run.text(t, "spending-summary"); got != "Total spending, Nov 2025 to Oct 2026: RON\u00a03,095.34" {
		t.Errorf("RON summary = %q", got)
	}
	run.waitFor(t, `document.querySelector("#spending-chart canvas") !== null`)
	run.hover(t, "spending-chart")
	run.selectValue(t, "currency-select", "EUR")
	run.waitFor(t, `document.getElementById("spending-summary")?.textContent.includes("€")`)

	// iPad portrait: the month goes under the chart.
	if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
		emulation.SetDeviceMetricsOverrideParams{Width: 768, Height: 1024, DeviceScaleFactor: 1}); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.querySelector("#spending-chart canvas").getBoundingClientRect().width <= 768`)
	canvas = run.canvasIn(t, "spending-chart")
	if canvas.Width <= 0 || canvas.Width > 768 || canvas.Height <= 0 {
		t.Errorf("768 px chart canvas = %+v", canvas)
	}
	if got := run.evalString(t, `String(document.getElementById("spending-month").getBoundingClientRect().top >= document.getElementById("spending-chart").getBoundingClientRect().bottom)`); got != "true" {
		t.Errorf("at 768 px the month is not under the chart")
	}
	overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](`document.documentElement.scrollWidth > 768`))
	if err != nil || overflow {
		t.Errorf("page scrolls horizontally at 768 px (err %v)", err)
	}
	run.hover(t, "spending-chart")

	run.noProblems(t)
}
