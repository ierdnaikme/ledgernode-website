package webtest

import (
	"fmt"
	"math"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

func TestIncomeSpendingView(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "income-spending")
	run.waitFor(t, `document.getElementById("income-spending-summary") !== null`)

	// Default range is the last 12 months with data: Nov 2025 to Oct 2026 (R25).
	// EUR 12M: income 3,275,000; spending 1,365,625 (avg 113,802); left over +1,909,375 (58%);
	// best month Nov 2025 (+169,735).
	if got := run.text(t, "income-spending-summary"); got != "Nov 2025 to Oct 2026: income €32,750.00, spending €13,656.25, left over +€19,093.75" {
		t.Errorf("EUR 12M summary = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#income-spending-figures .figure-tile")].map(e => [...e.children].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Income, last 12 months / €32,750.00 / Nov 2025 to Oct 2026|Spending / €13,656.25 / 42% of income|Left over / +€19,093.75 / 58% of income|Best month / +€1,697.35 / Nov 2025; lowest Aug 2026, 56%" {
		t.Errorf("EUR 12M figures = %q", got)
	}
	run.waitFor(t, `document.querySelector("#income-spending-chart canvas") !== null`)
	canvas := run.canvasIn(t, "income-spending-chart")
	if canvas.Count < 1 || canvas.Width <= 0 || canvas.Height <= 0 {
		t.Errorf("chart canvas = %+v", canvas)
	}
	time.Sleep(1500 * time.Millisecond) // the bars' entry animation
	// Default month panel shows latest month (Oct 2026) and its income sources (Salary €2,800.00).
	if got := run.evalString(t, `document.getElementById("income-spending-month")?.dataset.month + "/" + document.getElementById("income-spending-month")?.dataset.picked`); got != "2026-10/false" {
		t.Errorf("default month panel = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#income-spending-sources li")].map(e => e.textContent).join("|")`); got != "Salary€2,800.00" {
		t.Errorf("Oct 2026 income sources = %q", got)
	}
	// Month-by-month table (R26): 12 rows, best (Nov 2025) and lowest (Aug 2026) tags, and total row
	// equals the figures.
	if got := run.evalString(t, `String(document.querySelectorAll("#income-spending-table tbody tr").length)`); got != "12" {
		t.Errorf("12M table row count = %q", got)
	}
	if got := run.evalString(t, `document.querySelector('#income-spending-table tbody tr[data-tag="best"]')?.dataset.month + "|" + document.querySelector('#income-spending-table tbody tr[data-tag="lowest"]')?.dataset.month`); got != "2025-11|2026-08" {
		t.Errorf("best/lowest tags = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#income-spending-table-total > *")].map(e => e.textContent).join("|")`); got !=
		"Last 12 months|€32,750.00|€13,656.25|+€19,093.75|58% left over" {
		t.Errorf("12M table total row = %q", got)
	}
	run.screenshot(t, "income-spending", "light")
	run.screenshot(t, "income-spending", "dark")
	run.checkPickedBands(t, "income-spending", "income-spending-chart", "income-spending-month")

	// Clicking a table row (Nov 2025, best) picks that month in the address and updates the month panel.
	run.js(t, `document.querySelector('#income-spending-table tbody tr[data-month="2025-11"] button').click()`)
	run.waitFor(t, `location.hash === "#/income-spending?month=2025-11" && document.getElementById("income-spending-month")?.dataset.picked === "true"`)
	if got := run.text(t, "income-spending-month-heading"); got != "Nov 2025" {
		t.Errorf("picked month heading = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#income-spending-sources li")].map(e => e.textContent).join("|")`); got != "Salary€2,700.00|Uncategorized Income€150.00" {
		t.Errorf("Nov 2025 income sources = %q", got)
	}
	run.js(t, `history.back()`)
	run.waitFor(t, `location.hash === "#/income-spending" && document.getElementById("income-spending-month")?.dataset.picked === "false"`)

	// Range switch replaces the address and updates the figures to match incomeTotal and spendingTotal.
	run.click(t, "income-spending-range-24m")
	run.waitFor(t, `location.hash === "#/income-spending?range=24m" && document.getElementById("income-spending-summary").textContent.includes("Nov 2024")`)
	if got := run.text(t, "income-spending-summary"); got != "Nov 2024 to Oct 2026: income €64,150.00, spending €26,810.40, left over +€37,339.60" {
		t.Errorf("EUR 24M summary = %q", got)
	}
	if got := run.text(t, "income-spending-figure-income") + "|" + run.text(t, "income-spending-figure-spending"); got != "€64,150.00|€26,810.40" {
		t.Errorf("EUR 24M income/spending figures = %q", got)
	}
	run.click(t, "income-spending-range-6m")
	run.waitFor(t, `location.hash === "#/income-spending?range=6m" && document.getElementById("income-spending-summary").textContent.includes("May 2026")`)
	if got := run.text(t, "income-spending-figure-income") + "|" + run.text(t, "income-spending-figure-spending") + "|" + run.text(t, "income-spending-figure-best"); got != "€16,400.00|€6,840.20|+€1,673.45" {
		t.Errorf("EUR 6M figures = %q", got)
	}
	run.click(t, "income-spending-range-12m")
	run.waitFor(t, `location.hash === "#/income-spending" && document.getElementById("income-spending-summary").textContent.includes("Nov 2025")`)
	run.hover(t, "income-spending-chart")

	// RON 12M: income 280,146; spending 309,534; left over −29,388; best month Nov 2025 (+60,407), lowest Sep 2026 (−37,044).
	run.selectValue(t, "currency-select", "RON")
	run.waitFor(t, `document.getElementById("income-spending-summary")?.textContent.includes("RON")`)
	if got := run.text(t, "income-spending-summary"); got != "Nov 2025 to Oct 2026: income RON\u00a02,801.46, spending RON\u00a03,095.34, left over \u2212RON\u00a0293.88" {
		t.Errorf("RON 12M summary = %q", got)
	}
	if got := run.text(t, "income-spending-figure-income") + "|" + run.text(t, "income-spending-figure-spending") + "|" + run.text(t, "income-spending-figure-leftover"); got != "RON\u00a02,801.46|RON\u00a03,095.34|\u2212RON\u00a0293.88" {
		t.Errorf("RON 12M figures = %q", got)
	}
	// Picking RON Sep 2026 (no income) shows the no-income message in the month panel.
	run.js(t, `document.querySelector('#income-spending-table tbody tr[data-month="2026-09"] button').click()`)
	run.waitFor(t, `document.getElementById("income-spending-sources-empty") !== null`)
	run.js(t, `history.back()`)
	run.waitFor(t, `location.hash === "#/income-spending"`)
	run.waitFor(t, `document.querySelector("#income-spending-chart canvas") !== null`)
	run.hover(t, "income-spending-chart")
	run.selectValue(t, "currency-select", "EUR")
	run.waitFor(t, `document.getElementById("income-spending-summary")?.textContent.includes("€")`)

	// iPad portrait: the month panel goes under the chart.
	if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
		emulation.SetDeviceMetricsOverrideParams{Width: 768, Height: 1024, DeviceScaleFactor: 1}); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.querySelector("#income-spending-chart canvas").getBoundingClientRect().width <= 768`)
	canvas = run.canvasIn(t, "income-spending-chart")
	if canvas.Width <= 0 || canvas.Width > 768 || canvas.Height <= 0 {
		t.Errorf("768 px chart canvas = %+v", canvas)
	}
	if got := run.evalString(t, `String(document.getElementById("income-spending-month").getBoundingClientRect().top >= document.getElementById("income-spending-chart").getBoundingClientRect().bottom)`); got != "true" {
		t.Errorf("at 768 px the month panel is not under the chart")
	}
	overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](`document.documentElement.scrollWidth > 768`))
	if err != nil || overflow {
		t.Errorf("page scrolls horizontally at 768 px (err %v)", err)
	}
	run.hover(t, "income-spending-chart")

	run.noProblems(t)
}

// bandScan reads one row of a chart's canvas across the bars: the bars' spans and the span of the
// soft band behind the picked month, in canvas pixels.
type bandScan struct {
	Y    int      `json:"y"`
	Bars [][2]int `json:"bars"`
	// Band is the first and last pixel in the band's colour, or [-1, -1] when there is none.
	Band [2]int `json:"band"`
}

// scanBand picks a canvas row that crosses every bar and no grid line (each bar a run of at least
// 8 drawn pixels that are not the band's colour, no run as wide as a month) and
// returns it. The canvas is transparent where nothing is drawn, and the band's colour is --acc-soft.
func (r *appRun) scanBand(t *testing.T, containerID string, months int) bandScan {
	t.Helper()
	scan, err := chromedp.Run(r.ctx, chromedp.Evaluate[bandScan](`(() => {
		const canvas = document.querySelector("#`+containerID+` canvas");
		const style = getComputedStyle(document.documentElement);
		const rgb = (name) => { const c = document.createElement("canvas").getContext("2d"); c.fillStyle = style.getPropertyValue(name).trim(); c.fillRect(0, 0, 1, 1); return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3); };
		const band = rgb("--acc-soft");
		const near = (data, at, colour) => Math.abs(data[at] - colour[0]) <= 4 && Math.abs(data[at + 1] - colour[1]) <= 4 && Math.abs(data[at + 2] - colour[2]) <= 4;
		const ctx = canvas.getContext("2d");
		for (let f = 0.3; f <= 0.8; f += 0.01) {
			const y = Math.round(canvas.height * f);
			const data = ctx.getImageData(0, y, canvas.width, 1).data;
			const bars = [];
			let first = -1, last = -1, start = -1;
			for (let x = 0; x <= canvas.width; x++) {
				const at = x * 4;
				const isBand = x < canvas.width && near(data, at, band);
				const isBar = x < canvas.width && !isBand && data[at + 3] > 16;
				if (isBand) { if (first < 0) { first = x; } last = x; }
				if (isBar && start < 0) { start = x; }
				if (!isBar && start >= 0) { if (x - start >= 8) { bars.push([start, x - 1]); } start = -1; }
			}
			if (bars.length === `+fmt.Sprint(months)+` && bars.every(([a, b]) => b - a < canvas.width / `+fmt.Sprint(months)+`)) {
				return { y, bars, band: [first, last] };
			}
		}
		return { y: -1, bars: [], band: [-1, -1] };
	})()`))
	if err != nil {
		t.Fatal(err)
	}
	if scan.Y < 0 {
		t.Fatalf("%s: no canvas row crosses all %d bars", containerID, months)
	}

	return scan
}

// checkBand checks that the band behind the picked month spans exactly that month's slot: from
// half-way to the bar before to half-way to the bar after (the plot's edge for the first and the
// last month, a month's pitch away from the bar's centre).
func checkBand(t *testing.T, view, month string, picked int, scan bandScan) {
	t.Helper()
	centre := func(i int) float64 { return float64(scan.Bars[i][0]+scan.Bars[i][1]) / 2 }
	pitch := (centre(len(scan.Bars)-1) - centre(0)) / float64(len(scan.Bars)-1)
	left, right := centre(picked)-pitch/2, centre(picked)+pitch/2
	if scan.Band[0] < 0 {
		t.Errorf("%s %s: no band at row %d", view, month, scan.Y)
		return
	}
	if math.Abs(float64(scan.Band[0])-left) > 3 || math.Abs(float64(scan.Band[1])-right) > 3 {
		t.Errorf("%s %s: band spans %d to %d at row %d, want %.0f to %.0f (bars %v)", view, month, scan.Band[0], scan.Band[1], scan.Y, left, right, scan.Bars)
	}
}

// checkPickedBands picks the first, a middle, the second-to-last and the last month of the 12M
// chart through the address and checks the soft band behind each covers that month's slot and
// nothing else (R32: it stretched to the next month's centre, sat half a month early on the last
// one, and was missing on some). It leaves the address on the view with no month picked.
func (r *appRun) checkPickedBands(t *testing.T, tab, chartID, panelID string) {
	t.Helper()
	months := []string{"2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"}
	if _, err := chromedp.Run(r.ctx, chromedp.Evaluate[bool](`(document.getElementById("`+chartID+`").scrollIntoView({ block: "center" }), true)`)); err != nil {
		t.Fatal(err)
	}
	for _, picked := range []int{0, 4, 10, 11} {
		month := months[picked]
		r.js(t, `location.hash = "#/`+tab+`?month=`+month+`"`)
		r.waitFor(t, `document.getElementById("`+panelID+`")?.dataset.month === "`+month+`" && document.getElementById("`+panelID+`")?.dataset.picked === "true"`)
		time.Sleep(800 * time.Millisecond) // the redraw's animation
		checkBand(t, tab, month, picked, r.scanBand(t, chartID, len(months)))
	}
	r.js(t, `location.hash = "#/`+tab+`"`)
	r.waitFor(t, `document.getElementById("`+panelID+`")?.dataset.picked === "false"`)
}
