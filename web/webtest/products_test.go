package webtest

import (
	"fmt"
	"hash/fnv"
	"regexp"
	"testing"
	"time"
)

// productRow selects one row of the Products list by its product's normalized key.
func productRow(key string) string {
	return fmt.Sprintf(`document.querySelector('#products-list [role=option]:has(.product-row[data-product-key=%q])')`, key)
}

const productRowsText = `[...document.querySelectorAll("#products-list [role=option]")].map(r => [...r.querySelectorAll(".pr-name, .pr-meta, .pr-amount, .change-chip")].map(e => e.textContent).join(" / ")).join("|")`

func TestProductsView(t *testing.T) {
	run := showFixture(t)
	run.setWidth(t, 1440) // the list beside the detail; the sheet is checked at 768 below
	run.openTab(t, "products")
	run.waitFor(t, `document.getElementById("products-summary") !== null`)

	// M22: Products reads the mirror's 1.1 receipt tables and is no longer a prototype.
	if got := run.evalString(t, `String(document.getElementById("products-badge") === null && document.getElementById("products-note") === null)`); got != "true" {
		t.Error("the Products view still shows its Phase 0 prototype badge or note")
	}
	// The default period is September 2026 (see the Categories test), which holds the one receipt
	// (2026-09-12): lines 450 + 340 + 320 = 1,110 minor units over three products.
	if got := run.evalString(t, `document.getElementById("period-select").value`); got != "month:2026-09" {
		t.Errorf("default period = %q", got)
	}
	// P10: total, products, receipt lines and the discounts (bread's €0.50) in one sentence; the
	// Store and Period selects in the header; search, sort and filters inside the list card.
	if got := run.text(t, "products-summary"); got != "€11.10 on 3 products, 3 receipt lines · discounts saved €0.50" {
		t.Errorf("EUR summary = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#products-view .card-head select")].map(s => s.id + ":" + s.selectedOptions[0].textContent).join("|")`); got != "products-store:All stores|period-select:Sep 2026" {
		t.Errorf("header selects = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelector(".ld-list-card .ld-list-head #products-search") !== null && document.querySelector(".ld-list-card .ld-list-head #products-filter-up") !== null)`); got != "true" {
		t.Error("the products search and filters are not in the list card")
	}
	if got := run.text(t, "products-count"); got != "3 products" {
		t.Errorf("products count = %q", got)
	}
	// Each product was bought once: nothing to watch, and no change chip.
	if !run.present(t, "products-watch-none") {
		t.Error("the price watch is not empty in a month with one receipt")
	}
	if got := run.evalString(t, productRowsText); got !=
		"Whole grain  bread / Bought once · €4.50 / €4.50|Dish soap / Bought once · €3.40 / €3.40|BIO MILK 1L / Bought once · €3.20 / €3.20" {
		t.Errorf("product rows = %q", got)
	}
	if !run.present(t, "products-detail-hint") {
		t.Error("#products-detail-hint missing before a product is picked")
	}

	// Picking a row puts its token in the address, never its name (T14), and shows the detail
	// beside the list. Bio milk was bought once (R22): its one price and a sentence, no chart, and the
	// purchase with its store: gross 320, no discount, paid 320.
	run.js(t, productRow("bio milk 1l")+`.click()`)
	run.waitFor(t, productRow("bio milk 1l")+`.getAttribute("aria-selected") === "true"`)
	if got := run.evalString(t, `location.hash`); !regexp.MustCompile(`^#/products\?product=p[0-9a-f]{16}$`).MatchString(got) {
		t.Errorf("address after picking = %q", got)
	}
	run.waitFor(t, `document.querySelector("#products-detail #product-once") !== null && document.querySelectorAll("#products-occurrences tbody tr").length === 1`)
	if got := run.text(t, "product-once"); got != "Bought once so far. The price chart starts with the second purchase." {
		t.Errorf("bought-once sentence = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#product-figures .figure-tile")].map(e => e.textContent).join("|")`); got != "Price€3.20Sep 12, 2026 · Supermarket Alfa" {
		t.Errorf("bought-once figures = %q", got)
	}
	if got := run.evalString(t, `String(document.getElementById("products-history-chart") === null && document.getElementById("product-stores") === null && document.querySelector("#products-detail canvas") === null)`); got != "true" {
		t.Error("a product bought once shows a chart or the stores")
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#products-occurrences tbody tr")].map(r => [...r.cells].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Sep 12, 2026 / Supermarket Alfa / €3.20 / — / €3.20" {
		t.Errorf("occurrences = %q", got)
	}

	// Bread has a discount: gross 5.00, discount 0.50, paid 4.50.
	run.js(t, productRow("whole grain bread")+`.click()`)
	run.waitFor(t, `document.getElementById("product-detail-heading")?.textContent.startsWith("Whole grain") && document.querySelector("#products-occurrences tbody tr td:nth-child(3)")?.textContent === "€5.00"`)
	if got := run.evalString(t, `[...document.querySelectorAll("#products-occurrences tbody tr")].map(r => [...r.cells].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Sep 12, 2026 / Supermarket Alfa / €5.00 / −€0.50 / €4.50" {
		t.Errorf("bread occurrences = %q", got)
	}
	run.evalString(t, `(window.scrollTo(0, 0), "")`)
	run.screenshot(t, "products", "light")
	run.screenshot(t, "products", "dark")

	// Search and sort.
	run.setInput(t, "products-search", "soap")
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 1`)
	run.setInput(t, "products-search", "")
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 3`)
	run.selectValue(t, "products-sort", "name")
	if got := run.evalString(t, `[...document.querySelectorAll("#products-list .pr-name")].map(e => e.textContent).join("|")`); got != "BIO MILK 1L|Dish soap|Whole grain  bread" {
		t.Errorf("rows sorted by name = %q", got)
	}
	run.selectValue(t, "products-sort", "amount")
	// Nothing changed price, so "Price up" lists nothing.
	run.click(t, "products-filter-up")
	run.waitFor(t, `document.getElementById("products-no-match") !== null`)
	run.click(t, "products-filter-all")
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 3`)

	// A month without the receipt: the empty state. Coming back, the pick is still in the address (T7).
	run.selectValue(t, "period-select", "month:2026-08")
	run.waitFor(t, `document.getElementById("products-empty") !== null`)
	if got := run.text(t, "products-empty"); got != "No receipt lines in EUR for Aug 2026." {
		t.Errorf("empty month = %q", got)
	}
	run.selectValue(t, "period-select", "month:2026-09")
	run.waitFor(t, `document.getElementById("product-detail-heading")?.textContent.startsWith("Whole grain") === true`)

	// RON has no receipts.
	run.selectValue(t, "currency-select", "RON")
	run.waitFor(t, `document.getElementById("products-empty")?.textContent.includes("RON")`)
	if got := run.text(t, "products-empty"); got != "No receipt lines in RON for Sep 2026." {
		t.Errorf("RON empty = %q", got)
	}
	// RON does not know the picked product, so the pick leaves the address, a moment after the empty
	// state shows. Back in EUR before that, the pick would stay and open the side sheet at 768 below.
	run.waitFor(t, `location.hash === "#/products"`)
	run.selectValue(t, "currency-select", "EUR")
	run.waitFor(t, `document.getElementById("products-summary") !== null`)

	// iPad portrait: the list takes the width and a pick opens the side sheet.
	run.viewport(t, 768, 1024)
	run.waitFor(t, `window.innerWidth === 768 && document.getElementById("products-detail") === null`)
	run.js(t, productRow("dish soap")+`.click()`)
	run.waitFor(t, `document.querySelector("#products-sheet #product-detail") !== null && document.querySelectorAll("#products-occurrences tbody tr").length === 1`)
	if run.evalString(t, `String(document.documentElement.scrollWidth > 768)`) == "true" {
		t.Error("page scrolls horizontally at 768 px")
	}
	run.screenshot(t, "products-768", "light")
	run.js(t, `document.querySelector('#products-sheet .ld-sheet-head button').click()`)
	run.waitFor(t, `document.getElementById("products-sheet") === null`)

	run.noProblems(t)
}

// withExtraReceipts adds the five EUR receipts of reports/fixture.ts's receiptsFixtureClient to
// mirror-1.1 content: milk, apples and bread bought more than once at Supermarket Alfa and
// Supermarket Beta, at different prices.
func withExtraReceipts(content map[string]any) {
	tables := content["tables"].(map[string]any)
	type line struct {
		suffix, description, key string
		gross, discount          int
	}
	extra := []struct {
		id, transaction string
		date            any
		lines           []line
	}{
		{"1", "223B83EE-69AE-4C80-9E6E-756BC2E32CD5", "2026-08-10", []line{{"11", "BIO MILK 1L", "bio milk 1l", 300, 0}, {"12", "Apples 1kg", "apples 1kg", 250, 0}}},
		{"2", "F847B17C-5D83-4002-9E7A-9C8855EC4478", "2026-08-18", []line{{"21", "Bio milk 1 l", "bio milk 1l", 299, 0}}},
		{"3", "03806D79-A820-4875-9660-87C79F0B8EE7", "2026-09-20", []line{{"31", "BIO MILK 1L", "bio milk 1l", 350, 0}, {"32", "Olive oil 750ml", "olive oil 750ml", 899, 0}, {"33", "Apples 1kg", "apples 1kg", 250, 0}}},
		{"4", "6900402D-03B0-4A5B-BF61-9576EBB8AA51", "2026-10-11", []line{{"41", "BIO MILK 1L", "bio milk 1l", 360, 30}, {"42", "Apples 1kg", "apples 1kg", 300, 0}}},
		{"5", "B4F45E9D-9E1E-4BC8-BB35-E575191F5B73", nil, []line{{"51", "Whole grain bread", "whole grain bread", 480, 0}}},
	}
	receipts := tables["receipts"].([]any)
	lines := tables["receipt_lines"].([]any)
	for _, r := range extra {
		id := "RRRRRRRR-0000-4000-8000-00000000000" + r.id
		total := 0
		for order, l := range r.lines {
			total += l.gross - l.discount
			lines = append(lines, map[string]any{
				"id": "LLLLLLLL-0000-4000-8000-0000000000" + l.suffix, "receipt_id": id, "line_order": order,
				"description": l.description, "normalized_key": l.key, "gross_minor": l.gross,
				"discount_minor": l.discount, "net_minor": l.gross - l.discount, "product_type": "groceries",
				"category_id": "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9",
			})
		}
		receipts = append(receipts, map[string]any{
			"id": id, "transaction_id": r.transaction, "currency": "EUR", "receipt_date": r.date,
			"lines_total_minor": total, "paid_another_way_minor": 0, "paid_another_way_coverage": "all_lines",
			"applied_amount_minor": total, "parser_version": 1,
			"created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z",
		})
	}
	tables["receipts"] = receipts
	tables["receipt_lines"] = lines
}

// TestProductsPriceWatch shows the price watch over Last 12 months with the extra receipts (redesign
// plan R21): the largest changes first, and a card picks its product.
func TestProductsPriceWatch(t *testing.T) {
	s, run := shared(t)
	version, _, err := s.phone.Publish(t.Context(), mirrorContentFrom(t, "mirror-1.1.json", 0, withExtraReceipts), 1)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.setWidth(t, 1440)
	run.openTab(t, "products")
	run.waitFor(t, `document.getElementById("products-summary") !== null`)
	run.selectValue(t, "period-select", "last12")
	run.waitFor(t, `document.querySelectorAll("#products-watch .watch-card").length > 0`)

	// Apples €2.50 to €3.00 (▲ 20%), milk €3.00 to €3.30 (▲ 10%), bread €4.50 to €4.80 (▲ 7%); olive
	// oil and dish soap were bought once.
	if got := run.evalString(t, `[...document.querySelectorAll("#products-watch .watch-card")].map(c => [".watch-name", ".change-chip", ".watch-prices"].map(q => c.querySelector(q).textContent).join(" / ")).join("|")`); got !=
		"Apples 1kg / ▲ 20% / €2.50 → €3.00|BIO MILK 1L / ▲ 10% / €3.00 → €3.30|Whole grain  bread / ▲ 7% / €4.50 → €4.80" {
		t.Errorf("price watch = %q", got)
	}
	// Each row: times bought and the last price, then the total and the change (P10).
	if got := run.evalString(t, productRowsText); got !=
		"BIO MILK 1L / Bought 5 times · last €3.30 / €15.99 / ▲ 10%|"+
			"Whole grain  bread / Bought 2 times · last €4.80 / €9.30 / ▲ 7%|"+
			"Olive oil 750ml / Bought once · €8.99 / €8.99|"+
			"Apples 1kg / Bought 3 times · last €3.00 / €8.00 / ▲ 20%|"+
			"Dish soap / Bought once · €3.40 / €3.40" {
		t.Errorf("product rows = %q", got)
	}
	if got := run.text(t, "products-summary"); got != "€45.68 on 5 products, 12 receipt lines · discounts saved €0.80" {
		t.Errorf("last 12 months summary = %q", got)
	}
	// The Store filter narrows the list and the summary to Supermarket Beta's purchases: milk twice,
	// olive oil, bread (the receipt without a date) and apples once each.
	run.js(t, `(() => { const s = document.getElementById("products-store"); s.value = [...s.options].find(o => o.textContent === "Supermarket Beta").value; s.dispatchEvent(new Event("change", { bubbles: true })); })()`)
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 4`)
	if got := run.evalString(t, `[...document.querySelectorAll("#products-list .pr-name")].map(e => e.textContent).join("|")`); got != "Olive oil 750ml|BIO MILK 1L|Whole grain  bread|Apples 1kg" {
		t.Errorf("Supermarket Beta products = %q", got)
	}
	if got := run.text(t, "products-summary"); got != "€22.78 on 4 products, 5 receipt lines" {
		t.Errorf("Supermarket Beta summary = %q", got)
	}
	run.selectValue(t, "products-store", "")
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 5`)

	// The milk card picks milk: its row is selected and its history is beside the list.
	run.js(t, `document.querySelectorAll("#products-watch .watch-card")[1].click()`)
	run.waitFor(t, productRow("bio milk 1l")+`?.getAttribute("aria-selected") === "true"`)
	run.waitFor(t, `document.querySelectorAll("#products-detail #products-occurrences tbody tr").length === 5`)
	if got := run.evalString(t, `document.querySelectorAll("#products-watch .watch-card")[1].getAttribute("aria-pressed")`); got != "true" {
		t.Errorf("the picked card's aria-pressed = %q", got)
	}
	if got := run.evalString(t, `location.hash`); got != "#/products?product="+run.evalString(t, `document.querySelectorAll("#products-watch .watch-card")[1].dataset.productToken`) {
		t.Errorf("address after the card = %q", got)
	}

	// Milk's detail (R22), over all time: Alfa 3.00, 3.20, 3.30 (3.17 on average), Beta 2.99, 3.50
	// (3.245, rounded half away from zero to 3.25), so Alfa is the cheapest store on average.
	// P10: the header names how often and where; the tiles are the last, lowest and highest price
	// and what was spent (1,599 over five purchases, €3.20 on average).
	if got := run.text(t, "product-about"); got != "Bought 5 times at 2 stores since Aug 10, 2026" {
		t.Errorf("milk about = %q", got)
	}
	if !run.present(t, "product-category") {
		t.Error("milk has no category badge")
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#product-figures .figure-tile")].map(e => [...e.children].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Last price / €3.30 / Oct 11, 2026 · Supermarket Alfa|"+
			"Lowest / €2.99 / Aug 18, 2026 · Supermarket Beta|"+
			"Highest / €3.50 / Sep 20, 2026 · Supermarket Beta|"+
			"Spent / €15.99 / €3.20 on average" {
		t.Errorf("milk figures = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#product-stores li")].map(e => e.textContent).join("|")`); got !=
		"Supermarket Alfa€3.17 on average|Supermarket Beta€3.25 on average" {
		t.Errorf("milk stores = %q", got)
	}
	if got := run.text(t, "product-cheapest"); got != "Cheapest at Supermarket Alfa: €3.17 on average, €0.08 less than at Supermarket Beta." {
		t.Errorf("milk cheapest banner = %q", got)
	}
	// Five purchases fit the six shown: no "Show all".
	if run.present(t, "products-show-all") {
		t.Error("Show all offered for five purchases")
	}
	if run.present(t, "product-once") {
		t.Error("milk, bought five times, shows the bought-once sentence")
	}
	run.waitFor(t, `document.querySelector("#products-history-chart canvas") !== null`)
	history := run.canvasIn(t, "products-history-chart")
	if history.Count < 1 || history.Width <= 0 || history.Height <= 0 {
		t.Errorf("history canvas = %+v", history)
	}
	run.hover(t, "products-history-chart")
	// Every purchase, newest first, with its store, gross, discount and paid.
	if got := run.evalString(t, `[...document.querySelectorAll("#products-occurrences tbody tr")].map(r => [...r.cells].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Oct 11, 2026 / Supermarket Alfa / €3.60 / −€0.30 / €3.30|"+
			"Sep 20, 2026 / Supermarket Beta / €3.50 / — / €3.50|"+
			"Sep 12, 2026 / Supermarket Alfa / €3.20 / — / €3.20|"+
			"Aug 18, 2026 / Supermarket Beta / €2.99 / — / €2.99|"+
			"Aug 10, 2026 / Supermarket Alfa / €3.00 / — / €3.00" {
		t.Errorf("milk purchases = %q", got)
	}
	// The viewport only: a full-page capture remounts ListDetail's detail (R19 findings).
	run.evalString(t, `(document.getElementById("products-list").scrollIntoView({ block: "start" }), "")`)
	run.screenshotView(t, "products-detail", "light")
	run.screenshotView(t, "products-detail", "dark")

	// Sort by price change and filter "Price up": the three watched products, largest rise first.
	run.selectValue(t, "products-sort", "change")
	run.click(t, "products-filter-up")
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 3`)
	if got := run.evalString(t, `[...document.querySelectorAll("#products-list .pr-name")].map(e => e.textContent).join("|")`); got != "Apples 1kg|BIO MILK 1L|Whole grain  bread" {
		t.Errorf("rising products by change = %q", got)
	}
	if got := run.evalString(t, `document.querySelector("#products-filter-down .list-filter-count").textContent`); got != "0" {
		t.Errorf("price down count = %q", got)
	}

	run.evalString(t, `(window.scrollTo(0, 0), "")`)
	run.screenshot(t, "products-watch", "light")
	run.screenshot(t, "products-watch", "dark")

	run.noProblems(t)
}

// TestProductsShowAllPurchases gives milk seven purchases (the extra receipts plus two more lines on
// the first of them): the detail lists the newest six and a button shows all seven, then six again (P10).
func TestProductsShowAllPurchases(t *testing.T) {
	s, run := shared(t)
	content := mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		withExtraReceipts(content)
		tables := content["tables"].(map[string]any)
		lines := tables["receipt_lines"].([]any)
		for i, suffix := range []string{"13", "14"} {
			lines = append(lines, map[string]any{
				"id": "LLLLLLLL-0000-4000-8000-0000000000" + suffix, "receipt_id": "RRRRRRRR-0000-4000-8000-000000000001", "line_order": 2 + i,
				"description": "BIO MILK 1L", "normalized_key": "bio milk 1l", "gross_minor": 310, "discount_minor": 0, "net_minor": 310,
				"product_type": "groceries", "category_id": "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9",
			})
		}
		tables["receipt_lines"] = lines
		for _, row := range tables["receipts"].([]any) {
			receipt := row.(map[string]any)
			if receipt["id"] == "RRRRRRRR-0000-4000-8000-000000000001" {
				receipt["lines_total_minor"] = receipt["lines_total_minor"].(int) + 620
				receipt["applied_amount_minor"] = receipt["applied_amount_minor"].(int) + 620
			}
		}
	})
	version, _, err := s.phone.Publish(t.Context(), content, 1)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.setWidth(t, 1440)
	run.openTab(t, "products")
	run.waitFor(t, `document.getElementById("products-summary") !== null`)
	run.selectValue(t, "period-select", "last12")
	run.waitFor(t, productRow("bio milk 1l")+` !== null`)
	run.js(t, productRow("bio milk 1l")+`.click()`)
	run.waitFor(t, `document.querySelectorAll("#products-occurrences tbody tr").length === 6 && document.getElementById("products-show-all") !== null`)
	if got := run.text(t, "products-show-all"); got != "Show all 7 purchases" {
		t.Errorf("show all = %q", got)
	}
	run.click(t, "products-show-all")
	run.waitFor(t, `document.querySelectorAll("#products-occurrences tbody tr").length === 7`)
	if got := run.evalString(t, `document.getElementById("products-show-all").getAttribute("aria-expanded") + " " + document.getElementById("products-show-all").textContent`); got != "true Show the latest 6" {
		t.Errorf("expanded button = %q", got)
	}
	// The oldest purchase is last: Aug 10, 2026 at Supermarket Alfa.
	if got := run.evalString(t, `[...document.querySelectorAll("#products-occurrences tbody tr")].at(-1).cells[0].textContent`); got != "Aug 10, 2026" {
		t.Errorf("oldest purchase = %q", got)
	}
	run.click(t, "products-show-all")
	run.waitFor(t, `document.querySelectorAll("#products-occurrences tbody tr").length === 6`)
	run.noProblems(t)
}

// Two products of mirror-1.5.json, and the one withProducts adds.
const (
	productMilk   = "895B44B8-66AE-48B5-AE2A-D9197E43A1B2"
	productApples = "AAAAAAAA-0000-4000-8000-000000000001"
)

// withProducts adds the extra receipts to mirror-1.5 content as reports/fixture.ts's
// productsFixtureClient does: milk's quantities but for its last purchase, olive oil's quantity, and
// apples as one product with two receipt texts.
func withProducts(content map[string]any) {
	withExtraReceipts(content)
	tables := content["tables"].(map[string]any)
	add := func(table string, rows ...any) { tables[table] = append(tables[table].([]any), rows...) }
	line := func(suffix string) string { return "LLLLLLLL-0000-4000-8000-0000000000" + suffix }
	quantity := func(suffix string, amount int) any {
		return map[string]any{"receipt_line_id": line(suffix), "amount": amount, "unit": "ml"}
	}
	for _, row := range tables["receipt_lines"].([]any) {
		if l := row.(map[string]any); l["id"] == line("42") {
			l["description"], l["normalized_key"] = "APPLES LOOSE", "apples loose"
		}
	}
	add("products", map[string]any{"id": productApples, "name": "Gala apples", "common_name": "Apples"})
	add("product_texts",
		map[string]any{"normalized_key": "apples 1kg", "product_id": productApples},
		map[string]any{"normalized_key": "apples loose", "product_id": productApples})
	add("receipt_line_quantities", quantity("11", 1000), quantity("21", 1000), quantity("31", 2000), quantity("32", 750))
}

// TestProductsWithNamesAndUnitPrices shows a 1.5 mirror: products under their names, prices per liter
// and kilogram, and the addresses and searches that lead to them.
func TestProductsWithNamesAndUnitPrices(t *testing.T) {
	s, run := shared(t)
	version, _, err := s.phone.Publish(t.Context(), mirrorContentFrom(t, "mirror-1.5.json", 0, withProducts), 5)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.setWidth(t, 1440)
	run.openTab(t, "products")
	run.waitFor(t, `document.getElementById("products-summary") !== null`)
	run.selectValue(t, "period-select", "last12")
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 5`)

	// The same money as without names. Milk: €3.00 for 1 L, then €3.20 for 2 L on the reporting date,
	// Oct 1. Its last purchase and the second bread have no known quantity. Dish soap has no product.
	if got := run.text(t, "products-summary"); got != "€45.68 on 5 products, 12 receipt lines · discounts saved €0.80" {
		t.Errorf("summary = %q", got)
	}
	if got := run.evalString(t, productRowsText); got !=
		"Organic milk / Bought 5 times · last €1.60/L / €15.99 / ▼ 47%|"+
			"Boulangerie Éloi Whole-grain bread / Bought 2 times · last €6.00/kg / €9.30|"+
			"Olive oil 750ml / Bought once · €11.99/L / €8.99|"+
			"Gala apples / Bought 3 times · last €2.50 / €8.00 / as usual|"+
			"Dish soap / Bought once · €3.40 / €3.40" {
		t.Errorf("product rows = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#products-watch .watch-card")].map(c => [".watch-name", ".change-chip", ".watch-prices"].map(q => c.querySelector(q).textContent).join(" / ")).join("|")`); got !=
		"Organic milk / ▼ 47% / €3.00/L → €1.60/L" {
		t.Errorf("price watch = %q", got)
	}

	// The common name finds the product, and its address carries its id.
	run.setInput(t, "products-search", "milk")
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 1`)
	run.setInput(t, "products-search", "")
	run.waitFor(t, `document.querySelectorAll("#products-list [role=option]").length === 5`)
	run.js(t, productRow("bio milk 1l")+`.click()`)
	run.waitFor(t, `document.querySelectorAll("#products-detail #products-occurrences tbody tr").length === 5`)
	if got := run.evalString(t, `location.hash`); got != "#/products?product="+productMilk {
		t.Errorf("milk address = %q", got)
	}
	if got := run.evalString(t, `[...document.querySelectorAll("#product-figures .figure-tile")].map(e => [...e.children].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Last price / €1.60/L / Oct 1, 2026 · Supermarket Alfa|"+
			"Lowest / €1.60/L / Oct 1, 2026 · Supermarket Alfa|"+
			"Highest / €3.00/L / Aug 10, 2026 · Supermarket Alfa|"+
			"Spent / €15.99 / €2.12/L on average" {
		t.Errorf("milk figures = %q", got)
	}
	if got := run.text(t, "product-compared"); got != "The price per L is known for 4 of 5 purchases." {
		t.Errorf("milk compared = %q", got)
	}
	// Alfa: €6.20 for 3 L. Beta: €6.49 for 3 L.
	if got := run.text(t, "product-cheapest"); got != "Cheapest at Supermarket Alfa: €2.07/L on average, €0.09/L less than at Supermarket Beta." {
		t.Errorf("milk cheapest banner = %q", got)
	}
	run.waitFor(t, `document.querySelector("#products-history-chart canvas") !== null`)
	run.hover(t, "products-history-chart")
	if got := run.evalString(t, `[...document.querySelectorAll("#products-occurrences tbody tr")].map(r => [...r.cells].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Oct 11, 2026 / Supermarket Alfa / €3.60 / −€0.30 / €3.30 / —|"+
			"Oct 1, 2026 / Supermarket Alfa / €3.20 / — / €3.20 / €1.60/L|"+
			"Sep 20, 2026 / Supermarket Beta / €3.50 / — / €3.50 / €1.75/L|"+
			"Aug 18, 2026 / Supermarket Beta / €2.99 / — / €2.99 / €2.99/L|"+
			"Aug 10, 2026 / Supermarket Alfa / €3.00 / — / €3.00 / €3.00/L" {
		t.Errorf("milk purchases = %q", got)
	}
	run.evalString(t, `(document.getElementById("products-list").scrollIntoView({ block: "start" }), "")`)
	run.screenshotView(t, "products-units", "light")
	run.screenshotView(t, "products-units", "dark")

	// An address of a receipt text, as saved before the text had a product, goes on to the product.
	// Apples have no quantity: the lines with the text that cost the most are compared.
	hash := fnv.New64a()
	_, _ = hash.Write([]byte("apples loose"))
	run.js(t, fmt.Sprintf(`location.hash = "#/products?product=p%016x"`, hash.Sum64()))
	run.waitFor(t, `location.hash === "#/products?product=`+productApples+`" && document.getElementById("product-detail-heading")?.textContent === "Gala apples"`)
	run.waitFor(t, `document.querySelectorAll("#products-occurrences tbody tr").length === 3`)
	if got := run.text(t, "product-compared"); got != "Prices compare 2 of 3 purchases, those printed as “Apples 1kg”." {
		t.Errorf("apples compared = %q", got)
	}
	if got := run.evalString(t, `String(document.querySelectorAll("#products-occurrences thead th").length)`); got != "5" {
		t.Errorf("apples have %s columns, want no unit price", got)
	}

	// Bread: one purchase with a unit price, so its price and no chart.
	run.js(t, productRow("whole grain bread")+`.click()`)
	run.waitFor(t, `document.getElementById("product-detail-heading")?.textContent.includes("bread") && document.querySelectorAll("#products-occurrences tbody tr").length === 2`)
	if got := run.evalString(t, `[...document.querySelectorAll("#product-figures .figure-tile")].map(e => [...e.children].map(c => c.textContent).join(" / ")).join("|")`); got !=
		"Price / €6.00/kg / Oct 1, 2026 · Supermarket Alfa|Spent / €9.30" {
		t.Errorf("bread figures = %q", got)
	}
	if got := run.text(t, "product-once"); got != "Only one purchase has a price to compare so far. The price chart starts with the second." {
		t.Errorf("bread sentence = %q", got)
	}

	// The reporting date decides the month: the Sep 12 receipt is not in September.
	run.selectValue(t, "period-select", "month:2026-09")
	run.waitFor(t, `document.getElementById("products-count")?.textContent === "3 products"`)
	if got := run.text(t, "products-summary"); got != "€14.99 on 3 products, 3 receipt lines" {
		t.Errorf("September summary = %q", got)
	}

	run.noProblems(t)
}
