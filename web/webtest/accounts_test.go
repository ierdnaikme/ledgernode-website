package webtest

import (
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/chromedp"
)

type canvasInfo struct {
	Count  int     `json:"count"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
}

// canvasIn reports the first <canvas> inside the element and its box in the viewport.
func (r *appRun) canvasIn(t *testing.T, containerID string) canvasInfo {
	t.Helper()
	info, err := chromedp.Run(r.ctx, chromedp.Evaluate[canvasInfo](`(() => {
		const root = document.getElementById(`+"`"+containerID+"`"+`);
		const canvases = root === null ? [] : root.querySelectorAll("canvas");
		if (canvases.length === 0) { return { count: 0, width: 0, height: 0, x: 0, y: 0 }; }
		const box = canvases[0].getBoundingClientRect();
		return { count: canvases.length, width: box.width, height: box.height, x: box.x, y: box.y };
	})()`))
	if err != nil {
		t.Fatalf("canvas in %s: %v", containerID, err)
	}

	return info
}

// hover scrolls the chart into view (the headless viewport is shorter than the page) and moves the
// mouse over the middle of its canvas, which makes ECharts draw its tooltip.
func (r *appRun) hover(t *testing.T, containerID string) {
	t.Helper()
	if _, err := chromedp.Run(r.ctx, chromedp.Evaluate[bool](
		`(document.getElementById("`+containerID+`").scrollIntoView({ block: "center" }), true)`)); err != nil {
		t.Fatal(err)
	}
	canvas := r.canvasIn(t, containerID)
	x, y := canvas.X+canvas.Width/2, canvas.Y+canvas.Height/2
	for _, dx := range []float64{-20, 0, 20} {
		if _, err := chromedp.Call(r.ctx, input.DispatchMouseEvent, input.DispatchMouseEventParams{
			Type: input.DispatchMouseEventTypeMouseMoved, X: x + dx, Y: y,
		}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAccountsView(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	// The Dashboard is the default page.
	run.openTab(t, "accounts")
	run.waitFor(t, `document.getElementById("accounts-summary") !== null`)

	// EUR net worth: 4114079 + 850000 = 4964079 minor units.
	if got := run.text(t, "accounts-summary"); got != "€49,640.79" {
		t.Errorf("EUR summary = %q", got)
	}
	list := run.text(t, "accounts-list")
	for _, want := range []string{"Current account", "Checking", "€41,140.79", "Savings", "€8,500.00"} {
		if !strings.Contains(list, want) {
			t.Errorf("EUR list lacks %q: %q", want, list)
		}
	}
	if strings.Contains(list, "Travel wallet") {
		t.Errorf("EUR list shows the RON account: %q", list)
	}
	// The grouped list (R12): groups in order, the default badge, a 90-day line per row.
	if got := run.evalString(t, `[...document.querySelectorAll("#accounts-list .account-group")].map(g => g.dataset.group + ":" + g.querySelector(".account-group-total").textContent).join("|")`); got != "checking:€41,140.79|savings:€8,500.00" {
		t.Errorf("groups = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#accounts-list .account-default")].map(b => b.closest(".account-row").querySelector(".account-name").firstChild.textContent).join("|")`); got != "Current account" {
		t.Errorf("default badge on %q", got)
	}
	if got := run.evalString(t, `String([...document.querySelectorAll("#accounts-list .account-row")].every(r => (r.querySelector("svg.account-line polyline")?.getAttribute("points") ?? "").split(" ").length >= 2))`); got != "true" {
		t.Errorf("a row lacks its 90-day line")
	}

	run.waitFor(t, `document.querySelector("#accounts-chart canvas") !== null`)
	canvas := run.canvasIn(t, "accounts-chart")
	if canvas.Count < 1 || canvas.Width <= 0 || canvas.Height <= 0 {
		t.Errorf("chart canvas = %+v", canvas)
	}
	time.Sleep(1500 * time.Millisecond) // the line's entry animation
	run.screenshot(t, "accounts", "light")
	run.screenshot(t, "accounts", "dark")
	run.hover(t, "accounts-chart")

	// The hero (R11): assets and debts of the open EUR accounts, and where the money is.
	run.waitFor(t, `document.getElementById("accounts-assets") !== null`)
	if got := run.text(t, "accounts-assets") + " / " + run.text(t, "accounts-debts"); got != "€49,640.79 / €0.00" {
		t.Errorf("assets / debts = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#accounts-where .share-name")].map(n => n.textContent).join("|")`); got != "Bank accounts|Savings" {
		t.Errorf("where the money is = %q", got)
	}

	// The range switch (RD12): 1Y by default; each choice changes the change sentence and replaces
	// the history entry; the route carries the key.
	if got := run.evalString(t, `document.getElementById("accounts-range-1y").getAttribute("aria-pressed")`); got != "true" {
		t.Errorf("1Y is not the default range")
	}
	yearly := run.text(t, "accounts-change")
	if !strings.HasPrefix(yearly, "▲ €") || !strings.HasSuffix(yearly, " in the last year") {
		t.Errorf("1Y change = %q", yearly)
	}
	entries := run.evalString(t, `String(history.length)`)
	run.click(t, "accounts-range-all")
	run.waitFor(t, `document.getElementById("accounts-change")?.textContent.includes(" since ")`)
	all := run.text(t, "accounts-change")
	if all == yearly || !strings.HasPrefix(all, "▲ €") {
		t.Errorf("All change = %q (1Y %q)", all, yearly)
	}
	if got := run.evalString(t, `location.hash`); got != "#/accounts?range=all" {
		t.Errorf("address after All = %q", got)
	}
	if got := run.evalString(t, `String(history.length)`); got != entries {
		t.Errorf("a range pushed a history entry: %s, was %s", got, entries)
	}
	run.click(t, "accounts-range-3m")
	run.waitFor(t, `document.getElementById("accounts-change")?.textContent.endsWith(" in the last 3 months")`)
	run.waitFor(t, `document.querySelector("#accounts-chart canvas") !== null`)
	run.click(t, "accounts-range-1y")
	run.waitFor(t, `document.getElementById("accounts-change")?.textContent === `+jsString(yearly))
	if got := run.evalString(t, `location.hash`); got != "#/accounts" {
		t.Errorf("address back on 1Y = %q", got)
	}

	// The switcher exists because the data holds EUR and RON.
	if _, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](`(() => { const s = document.getElementById("currency-select");
		s.value = "RON"; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`)); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("accounts-summary")?.textContent.includes("RON")`)
	ron := run.text(t, "accounts-summary")
	t.Logf("RON summary = %q", ron)
	// Chrome puts a no-break space after the currency code.
	if ron != "RON\u00a01,017.48" {
		t.Errorf("RON summary = %q", ron)
	}
	if list := run.text(t, "accounts-list"); !strings.Contains(list, "Travel wallet") || strings.Contains(list, "Savings") {
		t.Errorf("RON list = %q", list)
	}
	run.waitFor(t, `document.querySelector("#accounts-chart canvas") !== null`)
	canvas = run.canvasIn(t, "accounts-chart")
	if canvas.Width <= 0 || canvas.Height <= 0 {
		t.Errorf("RON chart canvas = %+v", canvas)
	}
	run.hover(t, "accounts-chart")

	// iPad portrait: the chart fits the viewport.
	if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{Width: 768, Height: 1024, DeviceScaleFactor: 1}); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.querySelector("#accounts-chart canvas").getBoundingClientRect().width <= 768`)
	canvas = run.canvasIn(t, "accounts-chart")
	if canvas.Width <= 0 || canvas.Width > 768 || canvas.Height <= 0 {
		t.Errorf("768 px chart canvas = %+v", canvas)
	}
	overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](`document.documentElement.scrollWidth > 768`))
	if err != nil || overflow {
		t.Errorf("page scrolls horizontally at 768 px (err %v)", err)
	}
	run.hover(t, "accounts-chart")

	run.noProblems(t)
}

const currentAccountID = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2"

func TestAccountRowOpensItsTransactions(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "accounts")
	row := `#accounts-list a.account-row[data-account-id="` + currentAccountID + `"]`
	run.waitFor(t, `document.querySelector(`+jsString(row)+`) !== null`)
	if got := run.evalString(t, `document.querySelector(`+jsString(row)+`).getAttribute("href")`); got != "#/transactions?account="+currentAccountID {
		t.Errorf("row link = %q", got)
	}
	// The arrow shows on focus.
	run.js(t, `document.querySelector(`+jsString(row)+`).focus()`)
	run.waitFor(t, `getComputedStyle(document.querySelector(`+jsString(row+" .account-go")+`)).opacity === "1"`)
	run.js(t, `document.querySelector(`+jsString(row)+`).click()`)
	run.waitSelected(t, "transactions")
	if got := run.evalString(t, `location.hash`); got != "#/transactions?account="+currentAccountID {
		t.Errorf("address after the row = %q", got)
	}
	run.js(t, `history.back()`)
	run.waitSelected(t, "accounts")
	run.noProblems(t)
}

func TestArchivedAccountsFoldAway(t *testing.T) {
	s, run := shared(t)
	publishShown(t, s, run, mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		for _, raw := range content["tables"].(map[string]any)["user_accounts"].([]any) {
			if account := raw.(map[string]any); account["name"] == "Savings" {
				account["is_archived"] = int64(1)
			}
		}
	}), 1)
	run.openTab(t, "accounts")
	run.waitFor(t, `document.getElementById("accounts-archived-toggle") !== null`)
	if got := run.evalString(t, `[...document.querySelectorAll("#accounts-list .account-group")].map(g => g.dataset.group).join("|")`); got != "checking" {
		t.Errorf("groups with Savings archived = %q", got)
	}
	if got := run.text(t, "accounts-archived-toggle"); got != "Show archived (1)" {
		t.Errorf("toggle = %q", got)
	}
	if run.present(t, "accounts-archived") {
		t.Errorf("archived accounts show before the toggle")
	}
	run.click(t, "accounts-archived-toggle")
	run.waitFor(t, `document.querySelector("#accounts-archived .account-name")?.textContent === "Savings"`)
	if got := run.evalString(t, `document.getElementById("accounts-archived-toggle").getAttribute("aria-expanded")`); got != "true" {
		t.Errorf("aria-expanded = %q", got)
	}
	run.noProblems(t)
}
