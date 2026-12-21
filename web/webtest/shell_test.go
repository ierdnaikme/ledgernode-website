package webtest

import (
	"fmt"
	"strings"
	"testing"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
)

// The page shell of the redesign: routes in the address, the
// grouped sidebar, the rail and Jump to.

func (r *appRun) waitSelected(t *testing.T, id string) {
	t.Helper()
	r.waitFor(t, `document.getElementById("tab-`+id+`")?.getAttribute("aria-selected") === "true"
		&& document.getElementById("panel-`+id+`")?.hidden === false`)
}

// key sends one key press to the focused element; name is a chromedp/kb constant or a character.
func (r *appRun) key(t *testing.T, name string, options ...chromedp.KeyOption) {
	t.Helper()
	if err := chromedp.Do(r.ctx, chromedp.KeyEvent(name, options...)); err != nil {
		t.Fatalf("press %q: %v", name, err)
	}
}

func TestRoutesFollowBackAndForward(t *testing.T) {
	run := showFixture(t)
	run.openTab(t, "payees")
	if got := run.evalString(t, `location.hash`); got != "#/payees" {
		t.Errorf("address after opening Payees = %q, want #/payees", got)
	}
	run.openTab(t, "products")
	if got := run.evalString(t, `location.hash`); got != "#/products" {
		t.Errorf("address after opening Products = %q, want #/products", got)
	}

	run.js(t, `history.back()`)
	run.waitSelected(t, "payees")
	if got := run.evalString(t, `location.hash`); got != "#/payees" {
		t.Errorf("address after Back = %q, want #/payees", got)
	}
	run.js(t, `history.forward()`)
	run.waitSelected(t, "products")

	// An unknown view falls back to the default page and corrects the address, without an error.
	run.js(t, `history.pushState(null, "", "#/nowhere"); dispatchEvent(new PopStateEvent("popstate"))`)
	run.waitSelected(t, "dashboard")
	if got := run.evalString(t, `location.hash`); got != "#/" {
		t.Errorf("address after an unknown view = %q, want #/", got)
	}

	// Locking keeps the address; unlocking opens the same page.
	run.openTab(t, "flow")
	run.reloadAndUnlock(t)
	run.waitSelected(t, "flow")
	if got := run.evalString(t, `location.hash`); !strings.HasPrefix(got, "#/flow") {
		t.Errorf("address after reload = %q, want #/flow", got)
	}
	run.noProblems(t)
}

func TestSidebarArrowKeysCrossGroups(t *testing.T) {
	run := showFixture(t)
	run.openTab(t, "transactions")
	// Transactions ends Overview (the fixture has no Needs review); the next tab starts Reports.
	run.js(t, `document.getElementById("tab-transactions").focus()`)
	run.key(t, kb.ArrowDown)
	run.waitSelected(t, "spending")
	if got := run.evalString(t, `document.activeElement.id`); got != "tab-spending" {
		t.Errorf("focus after ArrowDown = %q, want tab-spending", got)
	}
	run.key(t, kb.ArrowUp)
	run.waitSelected(t, "transactions")
	run.key(t, kb.End)
	run.waitSelected(t, "data")
	run.key(t, kb.ArrowDown)
	run.waitSelected(t, "dashboard")
	headings := run.evalString(t, `[...document.querySelectorAll(".tabs-heading")].map(h => h.textContent).join("|")`)
	if headings != "Overview|Reports" {
		t.Errorf("group headings = %q, want Overview|Reports", headings)
	}
	run.noProblems(t)
}

func (r *appRun) setWidth(t *testing.T, width int64) {
	t.Helper()
	if _, err := chromedp.Call(r.ctx, emulation.SetDeviceMetricsOverride,
		emulation.SetDeviceMetricsOverrideParams{Width: width, Height: 900, DeviceScaleFactor: 1}); err != nil {
		t.Fatal(err)
	}
	r.waitFor(t, fmt.Sprintf(`window.innerWidth === %d`, width))
}

// The sidebar slides between its two widths and carries the fold button with it, so both conditions
// also wait for the slide to end: a click aimed at a moving button misses it.
const railShown = `document.querySelector(".shell")?.classList.contains("rail") === true
	&& document.getElementById("sidebar-fold").getAttribute("aria-expanded") === "false"
	&& document.querySelector(".sidebar").getBoundingClientRect().width < 100
	&& document.querySelector(".shell").getAnimations().length === 0`

const sidebarOpen = `document.querySelector(".shell")?.classList.contains("rail") === false
	&& document.getElementById("sidebar-fold").getAttribute("aria-expanded") === "true"
	&& document.querySelector(".sidebar").getBoundingClientRect().width > 200
	&& document.querySelector(".shell").getAnimations().length === 0`

func TestSidebarRail(t *testing.T) {
	run := showFixture(t)
	t.Cleanup(func() {
		// The next test starts with the sidebar open and the system's scheme.
		_, _ = chromedp.Run(run.ctx, chromedp.Evaluate[bool](`(localStorage.removeItem("lnweb.sidebar"), localStorage.removeItem("lnweb.theme"), true)`))
	})
	run.setWidth(t, 1440)
	run.openTab(t, "payees")
	run.waitFor(t, sidebarOpen)
	run.screenshot(t, "shell-open", "light")
	run.screenshot(t, "shell-open", "dark")

	// Fold with the button; the choice survives a reload and unlock.
	run.click(t, "sidebar-fold")
	run.waitFor(t, railShown)
	if got := run.evalString(t, `localStorage.getItem("lnweb.sidebar") ?? ""`); got != "rail" {
		t.Errorf("stored sidebar choice = %q, want rail", got)
	}
	run.reloadAndUnlock(t)
	run.waitSelected(t, "payees")
	run.waitFor(t, railShown)

	// Every control in the rail has an accessible name of its own, from aria-label (trap T13).
	unnamed := run.evalString(t, `[...document.querySelectorAll(".sidebar [role=tab], .sidebar button")]
		.filter(b => b.offsetParent !== null && (b.getAttribute("aria-label") ?? "").trim() === "")
		.map(b => b.id || b.className).join("|")`)
	if unnamed != "" {
		t.Errorf("rail controls without an accessible name: %q", unnamed)
	}
	if got := run.evalString(t, `document.getElementById("tab-payees").getAttribute("aria-label") + "/" + document.getElementById("tab-payees").title`); got != "Payees/Payees" {
		t.Errorf("rail tab name/title = %q, want Payees/Payees", got)
	}
	// The arrow keys still move in the rail.
	run.js(t, `document.getElementById("tab-payees").focus()`)
	run.key(t, kb.ArrowDown)
	run.waitSelected(t, "flow")

	// The scheme button opens the three choices beside the rail; Escape closes it.
	run.click(t, "theme-menu")
	run.waitFor(t, `document.querySelectorAll(".theme-menu-pop [data-theme-choice]").length === 3`)
	run.key(t, kb.Escape)
	run.waitFor(t, `document.querySelector(".theme-menu-pop") === null && document.activeElement.id === "theme-menu"`)

	run.screenshot(t, "shell-rail", "light")
	run.screenshot(t, "shell-rail", "dark")

	// "[" toggles from anywhere, but not while typing in a text field.
	run.js(t, `document.activeElement.blur()`)
	run.key(t, "[")
	run.waitFor(t, sidebarOpen)
	run.js(t, `const field = document.createElement("input"); field.id = "shell-probe"; document.body.append(field); field.focus()`)
	run.key(t, "[")
	if got := run.evalString(t, `String(document.querySelector(".shell").classList.contains("rail"))`); got != "false" {
		t.Errorf("[ in a text field folded the sidebar")
	}
	run.js(t, `document.getElementById("shell-probe").remove()`)
	run.key(t, "[")
	run.waitFor(t, railShown)
	run.key(t, "[")
	run.waitFor(t, sidebarOpen)

	// Below 56rem there is no rail: the top bar stays, and the fold button is not shown.
	run.click(t, "sidebar-fold")
	run.waitFor(t, railShown)
	run.setWidth(t, 820)
	run.waitFor(t, `getComputedStyle(document.getElementById("sidebar-fold")).display === "none"
		&& document.getElementById("tab-flow").getBoundingClientRect().width > 60`)
	run.noProblems(t)
}

func TestJumpTo(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "accounts")
	// ⌘K on a Mac, Ctrl+K elsewhere, as the page decides.
	modifier := chromedp.ModifierCtrl
	if run.evalString(t, `String(/Macintosh|Mac OS X|iPhone|iPad/.test(navigator.userAgent))`) == "true" {
		modifier = chromedp.ModifierMeta
	}
	run.js(t, `document.activeElement?.blur()`)
	run.key(t, "k", chromedp.KeyModifiers(modifier))
	run.waitFor(t, `document.getElementById("jump")?.open === true && document.activeElement?.id === "jump-search"`)
	run.waitFor(t, `document.querySelectorAll("#jump-options [role=option]").length > 10`)
	run.screenshotView(t, "jump", "light")
	run.screenshotView(t, "jump", "dark")
	run.key(t, "cafe lu")
	run.waitFor(t, `document.querySelectorAll("#jump-options [role=option]").length === 1`)
	run.key(t, kb.Enter)
	run.waitSelected(t, "payees")
	run.waitFor(t, `document.getElementById("jump") === null`)
	const cafeLuna = "E0C9739F-035F-499D-8A71-3ED6BCDDC589"
	if got := run.evalString(t, `location.hash`); got != "#/payees?payee="+cafeLuna {
		t.Errorf("address after jumping to Cafe Luna = %q", got)
	}
	// The address holds the id, never the name (trap T14).
	if got := run.evalString(t, `decodeURIComponent(location.href)`); strings.Contains(strings.ToLower(got), "cafe") {
		t.Errorf("the address holds a name: %q", got)
	}

	// "/" opens it too, Escape closes it; the sidebar capsule opens it, also in the rail.
	run.js(t, `document.activeElement?.blur()`)
	run.key(t, "/")
	run.waitFor(t, `document.getElementById("jump")?.open === true`)
	run.key(t, kb.Escape)
	run.waitFor(t, `document.getElementById("jump") === null`)
	run.click(t, "jump-open")
	run.waitFor(t, `document.getElementById("jump")?.open === true`)
	run.key(t, "Groc")
	run.waitFor(t, `[...document.querySelectorAll("#jump-options [role=option]")].some(o => o.textContent.includes("Category"))`)
	run.key(t, kb.Escape)
	run.waitFor(t, `document.getElementById("jump") === null`)
	run.noProblems(t)
}

// TestAllPagesWidthsAndSchemes checks every page at 1440, 1180, 820 and 600 px in both schemes
// , asserting no horizontal overflow at any width (T10).
func TestAllPagesWidthsAndSchemes(t *testing.T) {
	run := showFixture(t)
	pages := []struct {
		tab   string
		ready string
	}{
		{"dashboard", `document.getElementById("dashboard-recent") !== null`},
		{"accounts", `document.getElementById("accounts-list") !== null`},
		{"transactions", `document.getElementById("transactions-table") !== null`},
		{"spending", `document.getElementById("spending-heat-table") !== null`},
		{"income-spending", `document.getElementById("income-spending-table") !== null`},
		{"categories", `document.getElementById("categories-list") !== null`},
		{"payees", `document.getElementById("payees-list") !== null`},
		{"flow", `document.getElementById("flow-list") !== null`},
		{"products", `document.getElementById("products-list") !== null`},
		{"data", `document.getElementById("data-status") !== null`},
	}
	widths := []int64{1440, 1180, 820, 600}
	run.roomForScreenshots(t, len(pages)*len(widths)*2)

	for _, page := range pages {
		run.setWidth(t, 1440)
		run.openTab(t, page.tab)
		run.waitFor(t, page.ready)
		for _, width := range widths {
			run.setWidth(t, width)
			// Wait for every visible chart canvas in the active panel to fit inside the viewport (trap T10).
			run.waitFor(t, fmt.Sprintf(`[...document.querySelectorAll('#panel-%s canvas')].every(c => { const r = c.getBoundingClientRect(); return r.width === 0 || r.right <= %d; })`, page.tab, width))
			overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](fmt.Sprintf(`document.documentElement.scrollWidth > %d`, width)))
			if err != nil {
				t.Fatalf("%s at %d px: %v", page.tab, width, err)
			}
			if overflow {
				got := run.evalString(t, `String(document.documentElement.scrollWidth)`)
				t.Errorf("%s overflows horizontally at %d px (scrollWidth=%s)", page.tab, width, got)
			}
			run.screenshotView(t, fmt.Sprintf("r31-%s-%d", page.tab, width), "light")
			run.screenshotView(t, fmt.Sprintf("r31-%s-%d", page.tab, width), "dark")
		}
	}
	run.noProblems(t)
}

// TestKeyboardOnlyAcrossPages walks every view and its primary controls using only the keyboard (R31).
func TestKeyboardOnlyAcrossPages(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	run.openTab(t, "dashboard")

	// Walk all 10 sidebar tabs with ArrowDown (Overview -> Reports -> Data).
	expectedOrder := []string{"dashboard", "accounts", "transactions", "spending", "income-spending", "categories", "payees", "flow", "products", "data"}
	run.js(t, `document.getElementById("tab-dashboard").focus()`)
	for _, tab := range expectedOrder[1:] {
		run.key(t, kb.ArrowDown)
		run.waitSelected(t, tab)
	}

	// Data: toggle Technical names with Space.
	run.waitFor(t, `document.getElementById("data-technical-names") !== null`)
	run.js(t, `document.getElementById("data-technical-names").focus()`)
	run.key(t, " ")
	run.waitFor(t, `document.getElementById("data-technical-names").checked === true`)
	run.key(t, " ")
	run.waitFor(t, `document.getElementById("data-technical-names").checked === false`)

	// ListDetail views (Payees, Products, Categories): ArrowDown moves selection, Enter focuses detail.
	for _, view := range []struct {
		tab    string
		list   string
		detail string
	}{
		{"payees", "payees-list", "payees-detail"},
		{"products", "products-list", "products-detail"},
		{"categories", "categories-list", "categories-detail"},
	} {
		run.openTab(t, view.tab)
		run.waitFor(t, `document.querySelector('#`+view.list+` [role="option"]') !== null`)
		run.js(t, `document.querySelector('#`+view.list+` [role="option"][tabindex="0"]').focus()`)
		run.key(t, kb.ArrowDown)
		run.waitFor(t, `document.querySelector('#`+view.list+` [role="option"][aria-selected="true"]') !== null`)
		run.key(t, kb.Enter)
		run.waitFor(t, `document.getElementById("`+view.detail+`")?.contains(document.activeElement) === true`)
	}

	// Spending: keyboard activates a range option and a category chip.
	run.openTab(t, "spending")
	run.waitFor(t, `document.getElementById("spending-range-6m") !== null`)
	run.js(t, `document.getElementById("spending-range-6m").focus()`)
	run.key(t, kb.Enter)
	run.waitFor(t, `location.hash === "#/spending?range=6m"`)
	run.js(t, `document.getElementById("spending-range-12m").focus()`)
	run.key(t, kb.Enter)
	run.waitFor(t, `location.hash === "#/spending"`)

	// Income and spending: keyboard picks a month row in the table.
	run.openTab(t, "income-spending")
	run.waitFor(t, `document.querySelector("#income-spending-table tbody button") !== null`)
	run.js(t, `document.querySelector("#income-spending-table tbody button").focus()`)
	run.key(t, kb.Enter)
	run.waitFor(t, `document.getElementById("income-spending-month")?.dataset.picked === "true"`)

	// Money flow: keyboard picks a flow item to highlight it and show its top payees.
	run.openTab(t, "flow")
	run.waitFor(t, `document.querySelector("#flow-list button.flow-item") !== null`)
	run.js(t, `document.querySelector("#flow-list button.flow-item").focus()`)
	run.key(t, kb.Enter)
	run.waitFor(t, `document.getElementById("flow-picked") !== null`)

	run.noProblems(t)
}
