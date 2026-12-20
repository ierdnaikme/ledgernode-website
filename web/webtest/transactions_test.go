package webtest

import (
	"fmt"
	"strings"
	"testing"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

// The Transactions view (M37) over spec/vectors/mirror-1.1.json: 215 transactions, 167 EUR and 48
// RON. The expected numbers are worked out from the fixture file (see transactionsQuery.test.ts for
// the same figures at the query level).

const (
	txCount  = `document.getElementById("transactions-count")?.textContent`
	txTotals = `[...document.querySelectorAll("#transactions-totals li")].map(li => li.textContent).join("|")`
	txChips  = `[...document.querySelectorAll("#transactions-chips .chip .chip-text")].map(s => s.textContent).join("|")`
	txRows   = `document.querySelectorAll("#transactions-table tr.tx-row").length`
)

func (r *appRun) js(t *testing.T, expression string) {
	t.Helper()
	if _, err := chromedp.Run(r.ctx, chromedp.Evaluate[bool](`(() => { `+expression+`; return true; })()`)); err != nil {
		t.Fatal(err)
	}
}

func (r *appRun) evalInt(t *testing.T, expression string) int {
	t.Helper()
	value, err := chromedp.Run(r.ctx, chromedp.Evaluate[int](expression))
	if err != nil {
		t.Fatal(err)
	}

	return value
}

// waitCount waits for the footer to show the given count and fails with what it shows instead.
func (r *appRun) waitCount(t *testing.T, want string) {
	t.Helper()
	r.waitFor(t, txCount+` === "`+want+`"`)
}

func (r *appRun) openFilterBuilder(t *testing.T, field string) {
	t.Helper()
	r.click(t, "transactions-add-filter")
	r.waitFor(t, `document.getElementById("filter-field") !== null`)
	r.selectValue(t, "filter-field", field)
	r.waitFor(t, `document.getElementById("filter-operator") !== null`)
}

// pickChoice ticks the checkbox whose label is name.
func (r *appRun) pickChoice(t *testing.T, name string) {
	t.Helper()
	r.js(t, `[...document.querySelectorAll("#filter-builder .choice")].find(l => l.textContent === "`+name+`").querySelector("input").click()`)
}

func (r *appRun) setInput(t *testing.T, id, value string) {
	t.Helper()
	r.js(t, `const e = document.getElementById("`+id+`"); e.value = `+jsString(value)+`; e.dispatchEvent(new Event("input", { bubbles: true }))`)
}

func (r *appRun) openTransactions(t *testing.T) {
	t.Helper()
	r.openTab(t, "transactions")
	r.waitCount(t, "215 transactions")
}

func TestTransactionsFilterBuilder(t *testing.T) {
	run := showFixture(t)
	run.openTransactions(t)

	// Everything: income minus spending is +40,390.79 EUR and -482.52 RON; transfers and opening
	// balances are counted but not added (the footer says so).
	if got := run.evalString(t, txTotals); got != "EUR: €40,390.79|RON: -RON\u00a0482.52" {
		t.Errorf("totals = %q", got)
	}
	if got := run.text(t, "transactions-not-summed"); got != "Transfers, balance adjustments and opening balances are counted but not added up." {
		t.Errorf("footer note = %q", got)
	}

	// 200 rows at a time.
	if got := run.evalInt(t, txRows); got != 200 {
		t.Errorf("rows rendered = %d, want 200", got)
	}
	if got := run.text(t, "transactions-shown"); got != "Showing 200 of 215" {
		t.Errorf("shown = %q", got)
	}
	run.click(t, "transactions-show-more")
	run.waitFor(t, txRows+` === 215`)
	if run.present(t, "transactions-show-more") {
		t.Error("Show more is still offered after every row is shown")
	}

	// Newest first by default: the latest transaction is on 2026-10-25.
	if got := run.evalString(t, `document.querySelector("#transactions-table tr.tx-row td").textContent`); got != "Oct 25, 2026" {
		t.Errorf("first date = %q", got)
	}

	// First filter: Category is one of Groceries. 54 EUR rows (-4,037.28) and 26 RON rows
	// (-5,135.42); the two split transactions match through their Groceries leg.
	run.openFilterBuilder(t, "category")
	run.pickChoice(t, "Groceries")
	run.click(t, "filter-add")
	run.waitCount(t, "80 transactions")
	if got := run.evalString(t, txTotals); got != "EUR: -€4,037.28|RON: -RON\u00a05,135.42" {
		t.Errorf("category totals = %q", got)
	}
	if got := run.evalString(t, txChips); got != "Category is one of Groceries" {
		t.Errorf("chips = %q", got)
	}

	// Second filter: Currency is RON, ANDed: 26 rows.
	run.openFilterBuilder(t, "currency")
	run.selectValue(t, "filter-value-0", "RON")
	run.click(t, "filter-add")
	run.waitCount(t, "26 transactions")
	if got := run.evalString(t, txTotals); got != "RON: -RON\u00a05,135.42" {
		t.Errorf("two-filter totals = %q", got)
	}
	if got := run.evalString(t, txChips); got != "Category is one of Groceries|Currency is RON" {
		t.Errorf("chips = %q", got)
	}

	// A chip opens the builder on itself: Currency RON becomes EUR in place (54 EUR Groceries
	// rows), and RON again.
	run.js(t, `document.querySelector('#transactions-chips .chip-edit[aria-label="Edit filter: Currency is RON"]').click()`)
	run.waitFor(t, `document.getElementById("filter-builder-heading")?.textContent === "Edit filter"`)
	if got := run.evalString(t, `document.getElementById("filter-field").value + "|" + document.getElementById("filter-value-0").value`); got != "currency|RON" {
		t.Errorf("the builder opened on %q, want currency|RON", got)
	}
	run.selectValue(t, "filter-value-0", "EUR")
	run.click(t, "filter-add")
	run.waitCount(t, "54 transactions")
	if got := run.evalString(t, txChips); got != "Category is one of Groceries|Currency is EUR" {
		t.Errorf("after editing, chips = %q", got)
	}
	if got := run.evalString(t, txTotals); got != "EUR: -€4,037.28" {
		t.Errorf("after editing, totals = %q", got)
	}
	run.js(t, `document.querySelector('#transactions-chips .chip-edit[aria-label="Edit filter: Currency is EUR"]').click()`)
	run.waitFor(t, `document.getElementById("filter-value-0")?.value === "EUR"`)
	run.selectValue(t, "filter-value-0", "RON")
	run.click(t, "filter-add")
	run.waitCount(t, "26 transactions")

	// The filters stay while the person looks at another view and comes back.
	run.click(t, "tab-accounts")
	run.waitFor(t, `document.getElementById("accounts-summary") !== null`)
	run.click(t, "tab-transactions")
	run.waitCount(t, "26 transactions")

	// Remove the Category chip: all 48 RON rows remain (-482.52).
	run.js(t, `document.querySelector('#transactions-chips .chip-remove[aria-label^="Remove filter: Category"]').click()`)
	run.waitCount(t, "48 transactions")
	if got := run.evalString(t, txTotals); got != "RON: -RON\u00a0482.52" {
		t.Errorf("after removing one chip, totals = %q", got)
	}
	if got := run.evalString(t, txChips); got != "Currency is RON" {
		t.Errorf("chips = %q", got)
	}

	// Remove the last chip: back to everything.
	run.js(t, `document.querySelector("#transactions-chips .chip-remove").click()`)
	run.waitCount(t, "215 transactions")

	// A quick search matches a note; sorting by amount puts the largest expense (Sep rent, 900.00)
	// first.
	run.setInput(t, "transactions-search", "weekend")
	run.waitCount(t, "1 transaction")
	if got := run.evalString(t, txTotals); got != "EUR: -€87.50" {
		t.Errorf("search totals = %q", got)
	}
	run.setInput(t, "transactions-search", "50%")
	run.waitFor(t, `document.getElementById("transactions-empty") !== null`)
	run.waitCount(t, "0 transactions")
	run.setInput(t, "transactions-search", "")
	run.waitCount(t, "215 transactions")

	run.js(t, `document.querySelector('#transactions-table th button[aria-label="Sort by amount"]').click()`)
	run.waitFor(t, `document.querySelector("#transactions-table th[aria-sort=descending] button")?.getAttribute("aria-label") === "Sort by amount"`)
	run.js(t, `document.querySelector('#transactions-table th button[aria-label="Sort by amount"]').click()`)
	run.waitFor(t, `document.querySelector("#transactions-table th[aria-sort=ascending]") !== null
		&& document.querySelector("#transactions-table tr.tx-row .number").textContent === "-€900.00"`)

	run.noProblems(t)
}

const txPressed = `[...document.querySelectorAll(".quick-chip[aria-pressed=true]")].map(b => b.textContent).join("|")`

func TestTransactionsQuickChips(t *testing.T) {
	run := showFixture(t)
	run.openTransactions(t)

	// Type chips add up: 175 expenses, then 35 income on top. They are not listed as filter chips.
	run.js(t, `document.querySelector('.quick-chip[data-type="expense"]').click()`)
	run.waitCount(t, "175 transactions")
	run.js(t, `document.querySelector('.quick-chip[data-type="income"]').click()`)
	run.waitCount(t, "210 transactions")
	if got := run.evalString(t, txPressed); got != "Expenses|Income" {
		t.Errorf("pressed = %q", got)
	}
	if got := run.evalString(t, txChips); got != "" {
		t.Errorf("the type chips show as filters too: %q", got)
	}
	run.screenshot(t, "transactions-quick", "light")
	run.js(t, `document.querySelector('.quick-chip[data-type="expense"]').click()`)
	run.waitCount(t, "35 transactions")

	// One period at a time; pressing the pressed one releases it.
	run.js(t, `document.querySelector('.quick-chip[data-preset="thisYear"]').click()`)
	run.waitFor(t, `document.querySelector('.quick-chip[data-preset="thisYear"]').getAttribute("aria-pressed") === "true"`)
	run.js(t, `document.querySelector('.quick-chip[data-preset="lastMonth"]').click()`)
	run.waitFor(t, `document.querySelector('.quick-chip[data-preset="lastMonth"]').getAttribute("aria-pressed") === "true"
		&& document.querySelector('.quick-chip[data-preset="thisYear"]').getAttribute("aria-pressed") === "false"`)
	run.js(t, `document.querySelector('.quick-chip[data-preset="lastMonth"]').click()`)
	run.waitFor(t, `document.querySelector('.quick-chip[data-preset="lastMonth"]').getAttribute("aria-pressed") === "false"`)
	run.waitCount(t, "35 transactions")

	// Clear all releases the chips, removes the filters and empties the search.
	run.openFilterBuilder(t, "currency")
	run.selectValue(t, "filter-value-0", "RON")
	run.click(t, "filter-add")
	run.setInput(t, "transactions-search", "a")
	run.waitFor(t, `document.getElementById("transactions-clear") !== null`)
	run.click(t, "transactions-clear")
	run.waitCount(t, "215 transactions")
	if got := run.evalString(t, txPressed+` + "/" + `+txChips+` + "/" + document.getElementById("transactions-search").value`); got != "//" {
		t.Errorf("after Clear all: %q", got)
	}
	if run.present(t, "transactions-clear") {
		t.Error("Clear all is still offered with nothing to clear")
	}

	run.noProblems(t)
}

func TestTransactionsLayouts(t *testing.T) {
	run := showFixture(t)
	setViewport := func(width, height int64) {
		t.Helper()
		if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
			emulation.SetDeviceMetricsOverrideParams{Width: width, Height: height, DeviceScaleFactor: 1}); err != nil {
			t.Fatal(err)
		}
	}
	noOverflow := func(width int) {
		t.Helper()
		overflow, err := chromedp.Run(run.ctx, chromedp.Evaluate[bool](fmt.Sprintf(`document.documentElement.scrollWidth > %d`, width)))
		if err != nil || overflow {
			t.Errorf("page scrolls horizontally at %d px (err %v)", width, err)
		}
	}

	// Desktop: seven columns in one row, note and tags in their own cells, nothing below the row.
	setViewport(1280, 900)
	run.openTransactions(t)
	run.setInput(t, "transactions-search", "weekend")
	run.waitCount(t, "1 transaction")
	if got := run.evalInt(t, `document.querySelectorAll("#transactions-table thead th").length`); got != 7 {
		t.Errorf("desktop columns = %d, want 7", got)
	}
	if got := run.evalString(t, `[...document.querySelector("#transactions-table tr.tx-row").cells].map(c => c.textContent).join(" / ")`); got !=
		"Jan 18, 2026 / Hypermarket Delta / Split / Current account / Weekend shop /  / -€87.50" {
		t.Errorf("desktop row = %q", got)
	}
	if got := run.evalString(t, `String(getComputedStyle(document.querySelector("#transactions-table tr.tx-extra")).display)`); got != "none" {
		t.Errorf("desktop: the below-row note is displayed (%s)", got)
	}
	noOverflow(1280)

	// iPad portrait: the note and tags move below the row.
	setViewport(768, 1024)
	run.waitFor(t, `getComputedStyle(document.querySelector("#transactions-table tr.tx-extra")).display !== "none"`)
	if got := run.evalString(t, `String(getComputedStyle(document.querySelector("#transactions-table th.wide-only")).display)`); got != "none" {
		t.Errorf("768 px: the note column header is displayed (%s)", got)
	}
	below := run.evalString(t, `(() => { const row = document.querySelector("#transactions-table tr.tx-row"), extra = document.querySelector("#transactions-table tr.tx-extra");
		return String(extra.getBoundingClientRect().top >= row.getBoundingClientRect().bottom - 1 && extra.textContent === "Weekend shop"); })()`)
	if below != "true" {
		t.Errorf("768 px: the note is not below its row")
	}
	noOverflow(768)

	// Tags wrap below the row too: the Holiday tag rows, with the whole list showing.
	run.setInput(t, "transactions-search", "")
	run.waitCount(t, "215 transactions")
	run.click(t, "transactions-show-more")
	run.waitFor(t, txRows+` === 215`)
	if got := run.evalInt(t, `[...document.querySelectorAll("#transactions-table tr.tx-extra .tx-tags li")].filter(li => li.textContent === "Holiday" && li.getBoundingClientRect().height > 0).length`); got != 3 {
		t.Errorf("768 px: visible Holiday tags below their rows = %d, want 3", got)
	}
	noOverflow(768)

	run.noProblems(t)
}

// A note far longer than its column, with a word longer than the column too (a bank reference),
// stays on one line inside the card; its whole text is in the cell's title, and the row opens the
// palette (QD14).
func TestTransactionsLongTextStaysInTheCard(t *testing.T) {
	s, run := shared(t)
	long := "Weekend shop " + strings.Repeat("with a very long note ", 12) + "REF" + strings.Repeat("0123456789", 12)
	publishShown(t, s, run, mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		for _, row := range content["tables"].(map[string]any)["transactions"].([]any) {
			if tx := row.(map[string]any); tx["note"] == "Weekend shop" {
				tx["note"] = long
			}
		}
	}), 1)
	setViewport := func(width, height int64) {
		t.Helper()
		if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
			emulation.SetDeviceMetricsOverrideParams{Width: width, Height: height, DeviceScaleFactor: 1}); err != nil {
			t.Fatal(err)
		}
	}
	const (
		fits = `(() => { const table = document.getElementById("transactions-table"), box = document.getElementById("transactions-results");
			return String(table.getBoundingClientRect().width <= box.clientWidth + 0.5); })()`
		row = `document.querySelector("#transactions-table tr.tx-row")`
	)

	for _, width := range []int64{1280, 768} {
		setViewport(width, 900)
		run.showTab(t, "transactions", "transactions-count")
		run.setInput(t, "transactions-search", "weekend")
		run.waitCount(t, "1 transaction")
		run.waitFor(t, row+`.getAttribute("aria-haspopup") === "dialog"`)
		if got := run.evalString(t, fits); got != "true" {
			t.Errorf("%d px: the table is wider than its card", width)
		}
		if got := run.evalString(t, `document.querySelector("#transactions-table tr.tx-row td.tx-note").title === "`+long+`" ? "full" : "cut"`); got != "full" {
			t.Errorf("%d px: the note's title does not hold the whole note", width)
		}
		run.js(t, row+`.click()`)
		// This phone's snapshot takes no change kind, so the row opens the blocked view (QD14).
		run.waitDialog(t, "quick-entry")
		run.waitFor(t, `document.getElementById("quick-entry").dataset.mode === "blocked"`)
		run.screenshot(t, fmt.Sprintf("transactions-open-%d", width), "light")
		run.js(t, `document.getElementById("qe-blocked-close").click()`)
		run.waitFor(t, `document.getElementById("quick-entry") === null`)
		run.setInput(t, "transactions-search", "")
		run.waitCount(t, "215 transactions")
	}

	run.noProblems(t)
}

// M13: the search and the payee picker fold case, diacritics and width as the phone does, and a
// long picker has a box to narrow it.
func TestTransactionsFoldLikeThePhone(t *testing.T) {
	run := showFixture(t)
	run.openTransactions(t)
	// "Crème brûlée – anniversaire" is a note; the ASCII-only LIKE missed it.
	run.setInput(t, "transactions-search", "CREME BRULEE")
	run.waitCount(t, "1 transaction")
	run.setInput(t, "transactions-search", "ｃｒｅｍｅ")
	run.waitCount(t, "1 transaction")
	run.setInput(t, "transactions-search", "")
	run.waitCount(t, "215 transactions")

	run.openFilterBuilder(t, "payee")
	run.selectValue(t, "filter-operator", "oneOf")
	run.waitFor(t, `document.getElementById("filter-find") !== null`)
	run.setInput(t, "filter-find", "CAFÉ")
	run.waitFor(t, `[...document.querySelectorAll("#filter-builder .choice")].map((l) => l.textContent).join("|") === "Cafe Luna|Cafenea Dacia"`)
	run.setInput(t, "filter-find", "ＭＥＧＡ")
	run.waitFor(t, `[...document.querySelectorAll("#filter-builder .choice")].map((l) => l.textContent).join("|") === "Mega Piata"`)
}

func TestTransactionsFilteredToAnAccount(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440)
	// Something else narrows the list first: the route replaces it all with one chip (RD6).
	run.openTransactions(t)
	run.setInput(t, "transactions-search", "luna")
	run.waitFor(t, `document.getElementById("transactions-clear") !== null`)

	run.openTab(t, "accounts")
	row := `#accounts-list a.account-row[data-account-id="` + currentAccountID + `"]`
	run.waitFor(t, `document.querySelector(`+jsString(row)+`) !== null`)
	run.js(t, `document.querySelector(`+jsString(row)+`).click()`)
	run.waitSelected(t, "transactions")
	run.waitFor(t, `document.getElementById("account-header") !== null`)
	if got := run.evalString(t, txChips); got != "Account is Current account" {
		t.Errorf("chips = %q, want Account is Current account", got)
	}
	if got := run.evalString(t, `document.getElementById("transactions-search").value`); got != "" {
		t.Errorf("search = %q, want it cleared", got)
	}
	if got := run.text(t, "account-header-balance"); got != "€41,140.79" {
		t.Errorf("header balance = %q", got)
	}
	if got := run.evalString(t, `document.getElementById("account-header-name").firstChild.textContent`); got != "Current account" {
		t.Errorf("header name = %q", got)
	}
	if got := run.evalString(t, `document.getElementById("account-header-back").getAttribute("href")`); got != "#/accounts" {
		t.Errorf("breadcrumb = %q", got)
	}
	// Only the account's rows remain: 166 of the 215 (the Account column now holds the running balance,
	// so the count is the check).
	run.waitCount(t, "166 transactions")
	if got := run.evalString(t, `decodeURIComponent(location.href)`); strings.Contains(got, "Current account") {
		t.Errorf("the address holds the account's name: %q", got)
	}
	// R14 & P3: with only the account chip, newest first, Running balance sits as the last column
	// after Amount; the newest row's balance is the account's.
	run.waitFor(t, `document.getElementById("transactions-running-header") !== null`)
	if got := run.evalString(t, `document.querySelector("#transactions-table thead th:last-child")?.id ?? ""`); got != "transactions-running-header" {
		t.Errorf("last column header id = %q, want transactions-running-header", got)
	}
	if got := run.evalString(t, `document.querySelector("#transactions-table tr.tx-row td.tx-running")?.textContent ?? ""`); got != "€41,140.79" {
		t.Errorf("newest running balance = %q, want €41,140.79", got)
	}
	run.screenshot(t, "transactions-account", "light")
	run.screenshot(t, "transactions-account", "dark")
	// A second constraint (a search) brings the Account column back; clearing it shows the balance again.
	run.setInput(t, "transactions-search", "landlord")
	run.waitFor(t, `document.getElementById("transactions-running-header") === null && document.querySelector("#transactions-table th.col-account")?.textContent === "Account"`)
	run.setInput(t, "transactions-search", "")
	run.waitFor(t, `document.getElementById("transactions-running-header") !== null`)
	// Sorting by amount brings it back too.
	run.js(t, `document.querySelector("#transactions-table th.col-amount button").click()`)
	run.waitFor(t, `document.getElementById("transactions-running-header") === null`)
	run.js(t, `document.querySelector("#transactions-table th.col-date button").click()`)
	run.waitFor(t, `document.querySelector("#transactions-table th.col-date")?.getAttribute("aria-sort") === "descending"`)
	run.waitFor(t, `document.getElementById("transactions-running-header") !== null`)

	// Back returns to Accounts; Forward shows the account again.
	run.js(t, `history.back()`)
	run.waitSelected(t, "accounts")
	run.js(t, `history.forward()`)
	run.waitSelected(t, "transactions")
	run.waitFor(t, `document.getElementById("account-header") !== null`)

	// Removing the chip drops the parameter without a new history entry, and the header goes.
	entries := run.evalString(t, `String(history.length)`)
	run.js(t, `document.querySelector('#transactions-chips .chip-remove[aria-label^="Remove filter: Account"]').click()`)
	run.waitFor(t, `location.hash === "#/transactions" && document.getElementById("account-header") === null`)
	run.waitCount(t, "215 transactions")
	if got := run.evalString(t, `String(history.length)`); got != entries {
		t.Errorf("removing the chip pushed a history entry: %s, was %s", got, entries)
	}

	// An unknown account drops the parameter and filters nothing.
	run.js(t, `history.pushState(null, "", "#/transactions?account=NOPE"); dispatchEvent(new PopStateEvent("popstate"))`)
	run.waitFor(t, `location.hash === "#/transactions"`)
	if got := run.evalString(t, txChips); got != "" {
		t.Errorf("chips after an unknown account = %q", got)
	}
	run.noProblems(t)
}
