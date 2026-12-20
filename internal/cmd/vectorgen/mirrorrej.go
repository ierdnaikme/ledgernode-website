package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

type mirrorRejection struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	HeaderMinor int             `json:"header_minor"`
	ReaderMinor int             `json:"reader_minor"`
	Content     json.RawMessage `json:"content,omitempty"`
	ContentText string          `json:"content_text,omitempty"`
	Expect      mirrorExpect    `json:"expect"`
}

type mirrorExpect struct {
	OK        bool           `json:"ok"`
	Code      string         `json:"code,omitempty"`
	Table     string         `json:"table,omitempty"`
	Row       *int           `json:"row,omitempty"`
	RowCounts map[string]int `json:"row_counts,omitempty"`
}

func intp(n int) *int { return &n }

func buildMirrorRejections(m *mirrors) (any, error) {
	var cases []mirrorRejection
	base := func() map[string]any {
		var doc map[string]any
		_ = json.Unmarshal(m.small.bytes, &doc)

		return doc
	}
	rows := func(doc map[string]any, table string) []any { return doc["tables"].(map[string]any)[table].([]any) }
	row := func(doc map[string]any, table string, i int) map[string]any {
		return rows(doc, table)[i].(map[string]any)
	}
	add := func(name, desc string, edit func(map[string]any), expect mirrorExpect) {
		doc := base()
		edit(doc)
		b, _ := marshal(doc)
		cases = append(cases, mirrorRejection{Name: name, Description: desc, HeaderMinor: 0, ReaderMinor: 1, Content: b, Expect: expect})
	}
	text := func(name, desc, content string, expect mirrorExpect) {
		cases = append(cases, mirrorRejection{Name: name, Description: desc, HeaderMinor: 0, ReaderMinor: 1, ContentText: content, Expect: expect})
	}
	malformed := mirrorExpect{Code: mirrorschema.CodeMalformed}
	constraint := func(table string, row int) mirrorExpect {
		return mirrorExpect{Code: mirrorschema.CodeConstraint, Table: table, Row: intp(row)}
	}
	baseText := string(m.small.bytes)

	add("accepted-base", "The base content itself loads.", func(map[string]any) {}, mirrorExpect{OK: true, RowCounts: m.small.RowCounts})
	// mirror.malformed: shape.
	add("unknown-column", "A row has a member that is not a column.", func(d map[string]any) { row(d, "categories", 0)["extra"] = 1 }, malformed)
	add("unknown-column-in-user-accounts", "An unknown column in the first row of user_accounts.", func(d map[string]any) { row(d, "user_accounts", 0)["extra"] = "x" }, malformed)
	add("missing-column", "A row lacks a column.", func(d map[string]any) { delete(row(d, "categories", 0), "name") }, malformed)
	add("renamed-column", "A column under its camelCase name.", func(d map[string]any) {
		r := row(d, "categories", 0)
		r["normalizedName"] = r["normalized_name"]
		delete(r, "normalized_name")
	}, malformed)
	add("number-for-text", "A number where a column holds text.", func(d map[string]any) { row(d, "categories", 0)["name"] = 5 }, malformed)
	add("text-for-integer", "A string where a column holds an integer.", func(d map[string]any) { row(d, "transactions", 0)["amount_minor"] = "1000" }, malformed)
	add("boolean-for-integer", "true where a column holds 0 or 1.", func(d map[string]any) { row(d, "user_accounts", 0)["is_default"] = true }, malformed)
	add("null-in-a-column-that-is-not-nullable", "null in a NOT NULL column.", func(d map[string]any) { row(d, "categories", 0)["name"] = nil }, malformed)
	add("fractional-integer", "1000.5 in an integer column.", func(d map[string]any) { row(d, "transactions", 0)["amount_minor"] = 1000.5 }, malformed)
	text("integer-written-as-float", "1000.0 in an integer column.", strings.Replace(baseText, `"amount_minor":1000,"currency"`, `"amount_minor":1000.0,"currency"`, 1), malformed)
	text("integer-written-with-exponent", "1e3 in an integer column.", strings.Replace(baseText, `"amount_minor":1000,"currency"`, `"amount_minor":1e3,"currency"`, 1), malformed)
	text("integer-minus-zero", "-0 in an integer column.", strings.Replace(baseText, `"semantic_revision":0`, `"semantic_revision":-0`, 1), malformed)
	text("unsafe-integer", "9007199254740993 (2^53 + 1) in an integer column.", strings.Replace(baseText, `"opening_balance_minor":100000`, `"opening_balance_minor":9007199254740993`, 1), malformed)
	text("largest-safe-integer-is-accepted-by-the-shape-check", "9007199254740991 in opening_balance_minor: a safe integer, so the shape check passes and the load decides (it loads).", strings.Replace(baseText, `"opening_balance_minor":100000`, `"opening_balance_minor":9007199254740991`, 1), mirrorExpect{OK: true, RowCounts: m.small.RowCounts})
	add("unknown-table", "A table that minor 0 does not define.", func(d map[string]any) { d["tables"].(map[string]any)["extra"] = []any{} }, malformed)
	add("missing-table", "A required table is missing.", func(d map[string]any) { delete(d["tables"].(map[string]any), "tags") }, malformed)
	add("receipt-tables-in-a-1.0-document", "The header says 1.0 and the content carries the 1.1 tables.", func(d map[string]any) {
		t := d["tables"].(map[string]any)
		t["receipts"], t["receipt_lines"], t["receipt_product_memories"] = []any{}, []any{}, []any{}
	}, malformed)
	add("table-is-an-object", "A table is an object.", func(d map[string]any) { d["tables"].(map[string]any)["tags"] = map[string]any{} }, malformed)
	add("row-is-an-array", "A row is an array.", func(d map[string]any) { d["tables"].(map[string]any)["tags"] = []any{[]any{}} }, malformed)
	add("unknown-top-level-member", "An extra top-level member under a known minor.", func(d map[string]any) { d["extra"] = 1 }, malformed)
	add("missing-top-level-member", "anchors is missing.", func(d map[string]any) { delete(d, "anchors") }, malformed)
	add("interface-language-unknown", "interface_language is xx.", func(d map[string]any) { d["interface_language"] = "xx" }, malformed)
	add("interface-language-system", "interface_language is system: the phone must resolve it.", func(d map[string]any) { d["interface_language"] = "system" }, malformed)
	add("interface-language-uppercase", "interface_language is EN.", func(d map[string]any) { d["interface_language"] = "EN" }, malformed)
	add("base-currency-lowercase", "base_currency is eur.", func(d map[string]any) { d["base_currency"] = "eur" }, malformed)
	add("base-currency-four-letters", "base_currency is EURO.", func(d map[string]any) { d["base_currency"] = "EURO" }, malformed)
	add("months-three", "Three months instead of four.", func(d map[string]any) {
		d["anchors"].(map[string]any)["months"] = []any{"2026-08", "2026-09", "2026-10"}
	}, malformed)
	add("months-unsorted", "Months out of order.", func(d map[string]any) {
		d["anchors"].(map[string]any)["months"] = []any{"2026-07", "2026-09", "2026-08", "2026-10"}
	}, malformed)
	add("months-bad-format", "A month written 2026-13.", func(d map[string]any) {
		d["anchors"].(map[string]any)["months"] = []any{"2026-07", "2026-08", "2026-09", "2026-13"}
	}, malformed)
	add("anchor-row-unknown-member", "An account_balances row with an extra member.", func(d map[string]any) {
		d["anchors"].(map[string]any)["account_balances"].([]any)[0].(map[string]any)["x"] = 1
	}, malformed)
	text("duplicate-member", "base_currency appears twice with the same value.", strings.Replace(baseText, `"base_currency":"EUR"`, `"base_currency":"EUR","base_currency":"EUR"`, 1), malformed)
	text("duplicate-member-in-a-row", "A row repeats a column.", strings.Replace(baseText, `"normalized_name":"groceries"`, `"normalized_name":"groceries","normalized_name":"groceries"`, 1), malformed)
	text("trailing-data", "A second value after the object.", baseText+" {}", malformed)
	text("not-an-object", "The content is an array.", `[]`, malformed)
	text("not-json", "The content is the text nope.", `nope`, malformed)
	text("byte-order-mark", "A byte order mark before the object.", string(rune(0xfeff))+baseText, malformed)
	// mirror.constraint: the SQLite load.
	add("check-amount-not-positive", "ledger_entries row 1 has amount_minor 0: CHECK (amount_minor > 0).", func(d map[string]any) { row(d, "ledger_entries", 1)["amount_minor"] = 0 }, constraint("ledger_entries", 1))
	add("check-empty-name", "categories row 1 has an empty name: CHECK (length(name) > 0).", func(d map[string]any) { row(d, "categories", 1)["name"] = "" }, constraint("categories", 1))
	add("check-currency-lowercase", "user_accounts row 0 has currency eur.", func(d map[string]any) { row(d, "user_accounts", 0)["currency"] = "eur" }, constraint("user_accounts", 0))
	add("check-date-format", "transactions row 0 has a date that is not YYYY-MM-DD.", func(d map[string]any) { row(d, "transactions", 0)["transaction_date"] = "05/10/2026" }, constraint("transactions", 0))
	add("check-boolean-out-of-range", "tags-like flag: user_accounts row 0 has is_archived 2.", func(d map[string]any) { row(d, "user_accounts", 0)["is_archived"] = 2 }, constraint("user_accounts", 0))
	add("check-transfer-shape", "transactions row 0 is a transfer without a destination.", func(d map[string]any) { row(d, "transactions", 0)["type"] = "transfer" }, constraint("transactions", 0))
	add("check-ledger-account-shape", "ledger_accounts row with kind user_account and no user_account_id.", func(d map[string]any) {
		for i, r := range rows(d, "ledger_accounts") {
			if r.(map[string]any)["kind"] == "user_account" {
				r.(map[string]any)["user_account_id"] = nil
				_ = i
			}
		}
	}, constraint("ledger_accounts", ledgerRowOf(m, "user_account")))
	add("unique-category-name", "categories row 1 repeats row 0's normalized_name.", func(d map[string]any) {
		row(d, "categories", 1)["normalized_name"] = row(d, "categories", 0)["normalized_name"]
	}, constraint("categories", 1))
	add("unique-line-order", "ledger_entries row 1 repeats row 0's line_order within the transaction.", func(d map[string]any) {
		row(d, "ledger_entries", 1)["line_order"] = row(d, "ledger_entries", 0)["line_order"]
	}, constraint("ledger_entries", 1))
	add("unique-primary-key", "categories row 1 repeats row 0's id.", func(d map[string]any) { row(d, "categories", 1)["id"] = row(d, "categories", 0)["id"] }, constraint("categories", 1))
	add("foreign-key-ledger-account", "ledger_entries row 0 names a ledger account that is not in the document.", func(d map[string]any) {
		row(d, "ledger_entries", 0)["ledger_account_id"] = "NO-SUCH-LEDGER-ACCOUNT"
	}, constraint("ledger_entries", 0))
	add("foreign-key-category", "transactions row 0 names a category that is not in the document.", func(d map[string]any) { row(d, "transactions", 0)["category_id"] = "NO-SUCH-CATEGORY" }, constraint("transactions", 0))
	add("foreign-key-payee", "transactions row 0 names a payee that is not in the document.", func(d map[string]any) { row(d, "transactions", 0)["payee_id"] = "NO-SUCH-PAYEE" }, constraint("transactions", 0))
	add("foreign-key-account", "transactions row 0 names an account that is not in the document.", func(d map[string]any) { row(d, "transactions", 0)["account_id"] = "NO-SUCH-ACCOUNT" }, constraint("transactions", 0))

	// The minor rule.
	addReceipts := func(doc map[string]any) {
		t := doc["tables"].(map[string]any)
		t["receipts"], t["receipt_lines"], t["receipt_product_memories"] = []any{}, []any{}, []any{}
	}
	counts11 := map[string]int{"receipts": 0, "receipt_lines": 0, "receipt_product_memories": 0}
	counts := map[string]int{}
	for k, v := range m.small.RowCounts {
		counts[k] = v
	}
	for k, v := range counts11 {
		counts[k] = v
	}
	future := base()
	addReceipts(future)
	future["future_member"] = []any{1}
	future["tables"].(map[string]any)["future_table"] = []any{map[string]any{"x": 1}}
	b, _ := marshal(future)
	cases = append(cases,
		mirrorRejection{Name: "accepted-higher-minor-ignores-unknown-members", Description: "Header minor 7, reader minor 1: the reader requires the 1.1 tables, and an unknown top-level member and an unknown table are ignored and not loaded.", HeaderMinor: 7, ReaderMinor: 1, Content: b, Expect: mirrorExpect{OK: true, RowCounts: counts}},
		mirrorRejection{Name: "rejected-unknown-members-under-a-known-minor", Description: "The same content with header minor 1, which the reader knows: the extra members are rejected.", HeaderMinor: 1, ReaderMinor: 1, Content: b, Expect: malformed},
	)
	known := base()
	addReceipts(known)
	known["tables"].(map[string]any)["tags"] = []any{map[string]any{"extra": 1}}
	known["future_member"] = []any{1}
	b, _ = marshal(known)
	cases = append(cases, mirrorRejection{Name: "rejected-known-table-is-still-strict-under-a-higher-minor", Description: "Header minor 7: a table the reader knows must still have exactly its columns.", HeaderMinor: 7, ReaderMinor: 1, Content: b, Expect: malformed})
	noTables := base()
	delete(noTables, "tables")
	b, _ = marshal(noTables)
	cases = append(cases, mirrorRejection{Name: "rejected-required-member-missing-under-a-higher-minor", Description: "Header minor 7: tables is still required.", HeaderMinor: 7, ReaderMinor: 1, Content: b, Expect: malformed})
	with11 := base()
	addReceipts(with11)
	b, _ = marshal(with11)
	cases = append(cases,
		mirrorRejection{Name: "accepted-1.1-document-for-a-1.1-reader", Description: "Header minor 1, reader minor 1: empty receipt tables are fine.", HeaderMinor: 1, ReaderMinor: 1, Content: b, Expect: mirrorExpect{OK: true, RowCounts: counts}},
		mirrorRejection{Name: "accepted-1.1-document-for-a-1.0-reader", Description: "Header minor 1, reader minor 0: the receipt tables are ignored and not loaded.", HeaderMinor: 1, ReaderMinor: 0, Content: b, Expect: mirrorExpect{OK: true, RowCounts: m.small.RowCounts}},
	)

	if err := checkMirrorCases(cases); err != nil {
		return nil, err
	}

	return map[string]any{
		"description": "Mirror content rejections and minor-rule cases (spec/mirror.md). Each case gives the header minor, the reader's supported minor, the content (as an object, or as exact text when the defect is in the text) and the expected result. mirror.constraint cases name the table and the zero-based row index. Every rejection has one defect over the small base content.",
		"cases":       cases,
	}, nil
}

// ledgerRowOf returns the index of the first ledger_accounts row of a kind in the small base.
func ledgerRowOf(m *mirrors, kind string) int {
	var doc struct {
		Tables struct {
			LedgerAccounts []struct {
				Kind string `json:"kind"`
			} `json:"ledger_accounts"`
		} `json:"tables"`
	}
	_ = json.Unmarshal(m.small.bytes, &doc)
	for i, r := range doc.Tables.LedgerAccounts {
		if r.Kind == kind {
			return i
		}
	}

	return -1
}

// checkMirrorCases runs every case through the Go reference (Parse, then Load).
func checkMirrorCases(cases []mirrorRejection) error {
	for _, c := range cases {
		data := []byte(c.ContentText)
		if c.Content != nil {
			data = c.Content
		}
		content, err := mirrorschema.Parse(data, c.HeaderMinor, c.ReaderMinor)
		if err == nil {
			err = mirrorschema.Load(content)
		}
		if c.Expect.OK {
			if err != nil {
				return fmt.Errorf("%s: expected ok, got %w", c.Name, err)
			}
			if len(content.Tables) != len(c.Expect.RowCounts) {
				return fmt.Errorf("%s: %d tables loaded, expected %d", c.Name, len(content.Tables), len(c.Expect.RowCounts))
			}
			for table, n := range c.Expect.RowCounts {
				if len(content.Tables[table]) != n {
					return fmt.Errorf("%s: %s has %d rows, expected %d", c.Name, table, len(content.Tables[table]), n)
				}
			}

			continue
		}
		var e *specenc.Error
		if !errors.As(err, &e) || e.Code != c.Expect.Code {
			return fmt.Errorf("%s: expected %s: %w", c.Name, c.Expect.Code, err)
		}
		if c.Expect.Table != "" && (e.Table != c.Expect.Table || e.Row != *c.Expect.Row) {
			return fmt.Errorf("%s: %s row %d, expected %s row %d", c.Name, e.Table, e.Row, c.Expect.Table, *c.Expect.Row)
		}
	}

	return nil
}
