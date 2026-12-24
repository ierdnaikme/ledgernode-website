package main

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
)

// addTables returns content with more tables. Everything else stays as it is.
func addTables(content []byte, added map[string]any) ([]byte, error) {
	var top, tables map[string]json.RawMessage
	if err := json.Unmarshal(content, &top); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(top["tables"], &tables); err != nil {
		return nil, err
	}
	for name, rows := range added {
		raw, err := json.Marshal(rows)
		if err != nil {
			return nil, err
		}
		tables[name] = raw
	}
	raw, err := json.Marshal(tables)
	if err != nil {
		return nil, err
	}
	top["tables"] = raw

	return json.Marshal(top)
}

// buildMirror15 makes mirror-1.5.json: mirror-1.3.json, a reporting date for the transaction of its
// receipt, and the product tables for the lines of that receipt.
func buildMirror15(m *mirrors) (*mirrorFile, error) {
	var doc struct {
		Tables struct {
			Receipts []ledgerfixture.Receipt     `json:"receipts"`
			Lines    []ledgerfixture.ReceiptLine `json:"receipt_lines"`
		} `json:"tables"`
	}
	if err := json.Unmarshal(m.v13.bytes, &doc); err != nil {
		return nil, err
	}
	lines := map[string]string{}
	for _, l := range doc.Tables.Lines {
		lines[l.NormalizedKey] = l.ID
	}
	milk, bread := mid("product", "milk"), mid("product", "bread")
	products := []ledgerfixture.Product{
		{ID: milk, Name: "Organic milk", CommonName: ptr("Milk")},
		{ID: bread, Name: "Boulangerie Éloi Whole-grain bread"},
	}
	sortBy(products, func(r ledgerfixture.Product) string { return r.ID })
	texts := []ledgerfixture.ProductText{{NormalizedKey: "bio milk 1l", ProductID: milk}, {NormalizedKey: "whole grain bread", ProductID: bread}}
	quantities := []ledgerfixture.ReceiptLineQuantity{
		{ReceiptLineID: lines["bio milk 1l"], Amount: 2000, Unit: mirrorschema.UnitMilliliters},
		{ReceiptLineID: lines["whole grain bread"], Amount: 750, Unit: mirrorschema.UnitGrams},
	}
	sortBy(quantities, func(r ledgerfixture.ReceiptLineQuantity) string { return r.ReceiptLineID })
	dates := []ledgerfixture.TransactionReportingDate{{TransactionID: doc.Tables.Receipts[0].TransactionID, ReportingDate: "2026-10-01"}}
	content, err := addTables(m.v13.bytes, map[string]any{
		mirrorschema.TableReportingDates: dates, mirrorschema.TableProducts: products,
		mirrorschema.TableProductTexts: texts, mirrorschema.TableLineQuantities: quantities,
	})
	if err != nil {
		return nil, err
	}
	c, err := mirrorschema.Parse(content, 5, 5)
	if err != nil {
		return nil, err
	}
	if err := mirrorschema.Load(c); err != nil {
		return nil, err
	}
	if mm := mirrorschema.CompareAnchors(c.Anchors, mirrorschema.ComputeAnchors(c)); len(mm) != 0 {
		return nil, fmt.Errorf("mirror 1.5: anchors disagree: %v", mm)
	}
	counts := withCount(m.v13.RowCounts, mirrorschema.TableReportingDates, len(dates))
	counts[mirrorschema.TableProducts], counts[mirrorschema.TableProductTexts] = len(products), len(texts)
	counts[mirrorschema.TableLineQuantities] = len(quantities)

	return &mirrorFile{
		Description: "Mirror content, schema 1.5: mirror-1.3.json plus transaction_reporting_dates (1.4) and the product tables (1.5). The reporting date moves the transaction of the only receipt from September to October 2026, so the cases of reports-v1.json do not run on this file. Of the receipt's three lines, the milk leads to a product with a common name and bought 2,000 ml, the bread leads to a product without a common name and bought 750 g, and the dish soap has neither a product nor a known quantity.",
		Minor:       5, RowCounts: counts, Selection: m.v13.Selection, Content: content, bytes: content,
	}, nil
}

// smallBase15 is the base of the 1.5 rejections: the 1.3 base with a receipt of three lines, a
// reporting date, two products, three texts and two quantities.
func smallBase15() (map[string]any, map[string]int, error) {
	doc, counts, err := smallBase13()
	if err != nil {
		return nil, nil, err
	}
	b, err := json.Marshal(doc)
	if err != nil {
		return nil, nil, err
	}
	tx := smallLedger().Transactions[0]
	receipt := mid("small", "receipt")
	// The names give the lines and the products in the order of their IDs.
	lineIDs := []string{"LINE-0", "LINE-1", "LINE-2"}
	line := func(i int, text string, net int64, kind string) ledgerfixture.ReceiptLine {
		return ledgerfixture.ReceiptLine{
			ID: lineIDs[i], ReceiptID: receipt, LineOrder: int64(i), Description: strings.ToUpper(text), NormalizedKey: text,
			GrossMinor: net, NetMinor: net, ProductType: kind, CategoryID: *tx.CategoryID,
		}
	}
	added := map[string]any{
		"receipts": []ledgerfixture.Receipt{{
			ID: receipt, TransactionID: tx.ID, Currency: "EUR", ReceiptDate: ptr("2026-10-05"), LinesTotalMinor: 1000,
			PaidAnotherWayCoverage: "all_lines", AppliedAmountMinor: 1000, ParserVersion: 1, CreatedAt: tx.CreatedAt, UpdatedAt: tx.UpdatedAt,
		}},
		"receipt_lines": []ledgerfixture.ReceiptLine{
			line(0, "blue water 6x1.5l", 390, "drinks"), line(1, `blue water "m"`, 60, "drinks"), line(2, "scarf", 550, "clothing"),
		},
		mirrorschema.TableReportingDates: []ledgerfixture.TransactionReportingDate{{TransactionID: tx.ID, ReportingDate: "2026-10-31"}},
		mirrorschema.TableProducts:       []ledgerfixture.Product{{ID: "PRODUCT-0", Name: "Blue Water", CommonName: ptr("Water")}, {ID: "PRODUCT-1", Name: "Scarf"}},
		mirrorschema.TableProductTexts: []ledgerfixture.ProductText{
			{NormalizedKey: `blue water "m"`, ProductID: "PRODUCT-0"}, {NormalizedKey: "blue water 6x1.5l", ProductID: "PRODUCT-0"},
			{NormalizedKey: "scarf", ProductID: "PRODUCT-1"},
		},
		mirrorschema.TableLineQuantities: []ledgerfixture.ReceiptLineQuantity{
			{ReceiptLineID: lineIDs[0], Amount: 9000, Unit: mirrorschema.UnitMilliliters}, {ReceiptLineID: lineIDs[2], Amount: 1, Unit: mirrorschema.UnitPieces},
		},
	}
	if b, err = addTables(b, added); err != nil {
		return nil, nil, err
	}
	counts = withCount(counts, "receipts", 1)
	counts["receipt_lines"], counts[mirrorschema.TableReportingDates], counts[mirrorschema.TableProducts] = 3, 1, 2
	counts[mirrorschema.TableProductTexts], counts[mirrorschema.TableLineQuantities] = 3, 2
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, nil, err
	}

	return out, counts, nil
}

var productTables = []string{mirrorschema.TableProducts, mirrorschema.TableProductTexts, mirrorschema.TableLineQuantities}

// rejections15 collects the cases of mirror-rejections-1.5.json over smallBase15.
type rejections15 struct {
	counts map[string]int
	cases  []mirrorRejection
}

type document15 = map[string]any

func (r *rejections15) add(name, desc string, headerMinor, readerMinor int, edit func(document15), expect mirrorExpect) {
	doc, _, err := smallBase15()
	if err != nil {
		panic(err) // the same base was built before the first case
	}
	edit(doc)
	b, _ := marshal(doc)
	r.cases = append(r.cases, mirrorRejection{Name: name, Description: desc, HeaderMinor: headerMinor, ReaderMinor: readerMinor, Content: b, Expect: expect})
}

func (r *rejections15) case15(name, desc string, edit func(document15), expect mirrorExpect) {
	r.add(name, desc, 5, 5, edit, expect)
}

func tablesOf(doc document15) map[string]any { return doc["tables"].(map[string]any) }

func rowsOf(doc document15, table string) []any { return tablesOf(doc)[table].([]any) }

// set changes one value of one row.
func set(table string, row int, column string, value any) func(document15) {
	return func(d document15) { rowsOf(d, table)[row].(map[string]any)[column] = value }
}

// repeat appends a copy of the table's first row.
func repeat(table string) func(document15) {
	return func(d document15) { tablesOf(d)[table] = append(rowsOf(d, table), rowsOf(d, table)[0]) }
}

func dropProductTables(d document15) {
	for _, table := range productTables {
		delete(tablesOf(d), table)
	}
}

func buildMirrorRejections15() (any, error) {
	_, counts, err := smallBase15()
	if err != nil {
		return nil, err
	}
	r := &rejections15{counts: counts}
	r.accepted()
	r.malformed()
	r.constraints()
	r.minorRule()
	if err := checkMirrorCases(r.cases); err != nil {
		return nil, err
	}

	return map[string]any{
		"description": "Mirror content rejections and minor-rule cases for schema 1.5 (spec/mirror.md, sections 11 and 12), in the format of mirror-rejections-v1.json. The base is the small content of the 1.3 cases with one receipt of three lines, a reporting date, two products, three texts (two spellings lead to one product) and two quantities. Every rejection has one defect. mirror.constraint cases name the table and the zero-based row.",
		"cases":       r.cases,
	}, nil
}

func (r *rejections15) accepted() {
	const products, texts, quantities = mirrorschema.TableProducts, mirrorschema.TableProductTexts, mirrorschema.TableLineQuantities
	ok := mirrorExpect{OK: true, RowCounts: r.counts}
	r.case15("accepted-1.5-base", "The small base with a receipt and the three product tables loads under 1.5.", func(document15) {}, ok)
	empty := withCount(r.counts, products, 0)
	empty[texts], empty[quantities] = 0, 0
	r.case15("accepted-empty-product-tables", "The three tables may be empty: nothing is named and no quantity is known.", func(d document15) {
		for _, table := range productTables {
			tablesOf(d)[table] = []any{}
		}
	}, mirrorExpect{OK: true, RowCounts: empty})
	r.case15("accepted-same-name-twice", "Two products with one name: only the id tells them apart.", set(products, 1, "name", "Blue Water"), ok)
	r.case15("accepted-name-equals-common-name", "A product whose name is its common name.", set(products, 0, "name", "Water"), ok)
	r.case15("accepted-text-of-no-shipped-line", "A text that no shipped line prints: a reader does not check that.", set(texts, 2, "normalized_key", "no such line"), ok)
	r.case15("accepted-quantity-in-grams", "A quantity of one gram.", func(d document15) {
		set(quantities, 0, "amount", 1)(d)
		set(quantities, 0, "unit", mirrorschema.UnitGrams)(d)
	}, ok)
	r.case15("accepted-largest-quantity", "9007199254740991 (2^53 - 1) is the largest integer the mirror can hold.", set(quantities, 0, "amount", int64(9007199254740991)), ok)
}

func (r *rejections15) malformed() {
	const products, texts, quantities = mirrorschema.TableProducts, mirrorschema.TableProductTexts, mirrorschema.TableLineQuantities
	malformed := mirrorExpect{Code: mirrorschema.CodeMalformed}
	for _, table := range append([]string{mirrorschema.TableReportingDates}, productTables...) {
		r.case15(strings.ReplaceAll(table, "_", "-")+"-missing-under-1.5", "Header minor 5 and no "+table+" table.", func(d document15) { delete(tablesOf(d), table) }, malformed)
	}
	r.case15("table-is-an-object", "products is an object, not an array.", func(d document15) { tablesOf(d)[products] = map[string]any{} }, malformed)
	r.case15("product-extra-column", "A product with a brand: the name is sent finished.", set(products, 0, "brand", "Blue"), malformed)
	r.case15("product-missing-column", "A product without common_name: a null is written out.", func(d document15) { delete(rowsOf(d, products)[1].(map[string]any), "common_name") }, malformed)
	r.case15("product-name-null", "name is null.", set(products, 1, "name", nil), malformed)
	r.case15("text-product-null", "product_id is null: a text without a product has no row.", set(texts, 0, "product_id", nil), malformed)
	r.case15("quantity-amount-is-text", "amount is a string.", set(quantities, 0, "amount", "9000"), malformed)
	r.case15("quantity-unit-null", "unit is null.", set(quantities, 0, "unit", nil), malformed)
	doc, _, _ := smallBase15()
	b, _ := marshal(doc)
	number := func(name, desc, amount string) {
		r.cases = append(r.cases, mirrorRejection{
			Name: name, Description: desc, HeaderMinor: 5, ReaderMinor: 5,
			ContentText: strings.Replace(string(b), `"amount":9000`, `"amount":`+amount, 1), Expect: malformed,
		})
	}
	number("quantity-amount-is-a-fraction", "amount is 1.5: litres are sent as millilitres.", "1.5")
	number("quantity-amount-is-unsafe", "amount is 9007199254740992 (2^53).", "9007199254740992")
}

func (r *rejections15) constraints() {
	const products, texts, quantities = mirrorschema.TableProducts, mirrorschema.TableProductTexts, mirrorschema.TableLineQuantities
	const dates = mirrorschema.TableReportingDates
	reject := func(name, desc string, edit func(document15), table string, row int) {
		r.case15(name, desc, edit, mirrorExpect{Code: mirrorschema.CodeConstraint, Table: table, Row: intp(row)})
	}
	reject("reporting-date-format", "A reporting date that is not YYYY-MM-DD.", set(dates, 0, "reporting_date", "31.10.2026"), dates, 0)
	reject("reporting-date-transaction-not-shipped", "A reporting date for a transaction that is not in the mirror.", set(dates, 0, "transaction_id", "NOT-SHIPPED"), dates, 0)
	reject("product-id-empty", "A product with an empty id.", func(d document15) {
		tablesOf(d)[products] = append(rowsOf(d, products), map[string]any{"id": "", "name": "Bread", "common_name": nil})
	}, products, 2)
	reject("product-name-empty", "A product with an empty name.", set(products, 1, "name", ""), products, 1)
	reject("product-common-name-empty", "An empty common name: a product without one has null.", set(products, 1, "common_name", ""), products, 1)
	reject("product-twice", "Two products with one id.", repeat(products), products, 2)
	reject("text-empty", "An empty text: a line without a text leads to no product.", set(texts, 0, "normalized_key", ""), texts, 0)
	reject("text-twice", "One text with two rows.", repeat(texts), texts, 3)
	reject("text-product-not-shipped", "A text that leads to a product that is not in the mirror.", set(texts, 1, "product_id", "NOT-SHIPPED"), texts, 1)
	reject("quantity-zero", "A quantity of 0: an unknown quantity has no row.", set(quantities, 0, "amount", 0), quantities, 0)
	reject("quantity-negative", "A quantity below 0.", set(quantities, 1, "amount", -1), quantities, 1)
	reject("quantity-in-litres", "unit l: litres are sent as millilitres.", set(quantities, 0, "unit", "l"), quantities, 0)
	reject("quantity-unit-upper-case", "unit ML.", set(quantities, 0, "unit", "ML"), quantities, 0)
	reject("quantity-twice", "One line with two quantities.", repeat(quantities), quantities, 2)
	reject("quantity-line-not-shipped", "A quantity for a receipt line that is not in the mirror.", set(quantities, 1, "receipt_line_id", "NOT-SHIPPED"), quantities, 1)
}

func (r *rejections15) minorRule() {
	malformed := mirrorExpect{Code: mirrorschema.CodeMalformed}
	upTo := func(minor int) mirrorExpect {
		counts := map[string]int{}
		for _, table := range mirrorschema.TablesFor(minor) {
			counts[table.Name] = r.counts[table.Name]
		}

		return mirrorExpect{OK: true, RowCounts: counts}
	}
	none := func(document15) {}
	r.add("accepted-1.5-document-for-a-1.4-reader", "Header minor 5, reader minor 4: the 1.4 members are required and the product tables are ignored.", 5, 4, none, upTo(4))
	r.add("accepted-broken-product-tables-for-a-1.4-reader", "Header minor 5, reader minor 4: a product table that is not valid is ignored with the rest of the 1.5 members.", 5, 4, set(mirrorschema.TableProducts, 0, "extra", 1), upTo(4))
	r.add("accepted-1.5-document-for-a-1.1-reader", "Header minor 5, reader minor 1: everything that 1.2 to 1.5 added is ignored.", 5, 1, none, upTo(1))
	r.add("accepted-1.4-document-for-a-1.5-reader", "Header minor 4, reader minor 5: a 1.4 document has no product tables and is read as 1.4.", 4, 5, dropProductTables, upTo(4))
	r.add("rejected-product-tables-in-a-1.4-document", "Header minor 4, reader minor 5: a known minor must have exactly its tables.", 4, 5, none, malformed)
	r.add("accepted-higher-minor-for-a-1.5-reader", "Header minor 6, reader minor 5: everything up to 1.5 is required and strict, and anything else is ignored.", 6, 5, func(d document15) {
		tablesOf(d)["future_table"] = []any{}
	}, upTo(5))
	r.add("rejected-higher-minor-still-requires-the-product-tables", "Header minor 6, reader minor 5: the product tables are required; here they are missing.", 6, 5, dropProductTables, malformed)
}
