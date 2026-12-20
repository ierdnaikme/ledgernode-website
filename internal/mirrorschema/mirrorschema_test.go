package mirrorschema

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/spec"
)

func TestTablesEqualTheJSONSchema(t *testing.T) {
	var s struct {
		Defs struct {
			Rows map[string]struct {
				Required   []string                  `json:"required"`
				Since      int                       `json:"x-since-minor"`
				Properties map[string]map[string]any `json:"properties"`
			} `json:"rows"`
		} `json:"$defs"`
	}
	if err := json.Unmarshal(spec.MirrorSchemaJSON, &s); err != nil {
		t.Fatal(err)
	}
	tables := Tables()
	if len(tables) != 14 || len(s.Defs.Rows) != 14 {
		t.Fatalf("%d tables, schema has %d", len(tables), len(s.Defs.Rows))
	}
	for _, tb := range tables {
		def, ok := s.Defs.Rows[tb.Name]
		if !ok || def.Since != tb.Since {
			t.Errorf("%s: schema entry %v, since %d vs %d", tb.Name, ok, def.Since, tb.Since)

			continue
		}
		var names []string
		for _, c := range tb.Columns {
			names = append(names, c.Name)
			base := "string"
			if c.Integer {
				base = "integer"
			}
			var want any = base
			if c.Nullable {
				want = []any{base, "null"}
			}
			if !reflect.DeepEqual(def.Properties[c.Name]["type"], want) {
				t.Errorf("%s.%s: schema type %v, want %v", tb.Name, c.Name, def.Properties[c.Name]["type"], want)
			}
		}
		if !reflect.DeepEqual(def.Required, names) {
			t.Errorf("%s: required %v, columns %v", tb.Name, def.Required, names)
		}
	}
}

func TestTablesEqualSQLite(t *testing.T) {
	ddl, err := spec.ReferenceDDL()
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	ctx := context.Background()
	db.SetMaxOpenConns(1)
	for _, d := range ddl {
		if _, err := db.ExecContext(ctx, d.SQL); err != nil {
			t.Fatalf("%s: %v", d.Table, err)
		}
	}
	for _, tb := range Tables() {
		rs, err := db.QueryContext(ctx, "SELECT name, type, \"notnull\", pk FROM pragma_table_info(?)", tb.Name)
		if err != nil {
			t.Fatal(err)
		}
		i := 0
		for rs.Next() {
			var name, typ string
			var notNull, pk int
			if err := rs.Scan(&name, &typ, &notNull, &pk); err != nil {
				t.Fatal(err)
			}
			c := tb.Columns[i]
			wantType := "TEXT"
			if c.Integer {
				wantType = "INTEGER"
			}
			if name != c.Name || typ != wantType || c.Nullable == (notNull == 1 || pk > 0) {
				t.Errorf("%s column %d: sqlite %s %s notnull=%d pk=%d, spec %+v", tb.Name, i, name, typ, notNull, pk, c)
			}
			i++
		}
		_ = rs.Close()
		if i != len(tb.Columns) {
			t.Errorf("%s: sqlite has %d columns, spec %d", tb.Name, i, len(tb.Columns))
		}
	}
}

func TestFixtureParsesLoadsAndItsAnchorsMatch(t *testing.T) {
	for minor, wantTables := range map[int]int{0: 9, 1: 12} {
		doc := fixtureDoc(t, minor)
		c, err := Parse(marshal(t, doc), minor, SupportedMinor)
		if err != nil {
			t.Fatalf("minor %d: %v", minor, err)
		}
		if len(c.Tables) != wantTables || len(c.Tables["transactions"]) != 215 || len(c.Tables["ledger_entries"]) != 432 {
			t.Errorf("minor %d: %d tables, %d transactions", minor, len(c.Tables), len(c.Tables["transactions"]))
		}
		if err := Load(c); err != nil {
			t.Errorf("minor %d: load: %v", minor, err)
		}
		if m := CompareAnchors(c.Anchors, ComputeAnchors(c)); len(m) != 0 {
			t.Errorf("minor %d: mismatches %v", minor, m)
		}
		if len(c.Anchors.AccountBalances) != 3 || len(c.Anchors.CategoryMonths) == 0 {
			t.Errorf("anchors: %+v", c.Anchors)
		}
	}
}

func parseCode(doc map[string]any, minor int) string {
	b, _ := json.Marshal(doc)
	_, err := Parse(b, minor, SupportedMinor)

	return specenc.CodeOf(err)
}

func TestParseRejections(t *testing.T) {
	cases := map[string]func(map[string]any){
		"unknown column": func(d map[string]any) { rows(d, "tags")[0].(map[string]any)["extra"] = "x" },
		"missing column": func(d map[string]any) { delete(rows(d, "tags")[0].(map[string]any), "name") },
		"wrong type":     func(d map[string]any) { rows(d, "tags")[0].(map[string]any)["name"] = 5 },
		"null not nullable": func(d map[string]any) {
			rows(d, "tags")[0].(map[string]any)["name"] = nil
		},
		"float integer": func(d map[string]any) { rows(d, "tags")[0].(map[string]any)["is_archived"] = 0.5 },
		"unknown table": func(d map[string]any) { d["tables"].(map[string]any)["extra"] = []any{} },
		"missing table": func(d map[string]any) { delete(d["tables"].(map[string]any), "tags") },
		"1.1 table in a 1.0 document": func(d map[string]any) {
			d["tables"].(map[string]any)["receipts"] = []any{}
		},
		"bad language":      func(d map[string]any) { d["interface_language"] = "xx" },
		"system language":   func(d map[string]any) { d["interface_language"] = "system" },
		"bad currency":      func(d map[string]any) { d["base_currency"] = "eur" },
		"unknown top level": func(d map[string]any) { d["extra"] = 1 },
		"missing anchors":   func(d map[string]any) { delete(d, "anchors") },
		"three months": func(d map[string]any) {
			d["anchors"].(map[string]any)["months"] = []any{"2026-08", "2026-09", "2026-10"}
		},
		"unsorted months": func(d map[string]any) {
			d["anchors"].(map[string]any)["months"] = []any{"2026-07", "2026-09", "2026-08", "2026-10"}
		},
		"table not array": func(d map[string]any) { d["tables"].(map[string]any)["tags"] = map[string]any{} },
	}
	for name, mutate := range cases {
		doc := roundTrip(t, fixtureDoc(t, 0))
		mutate(doc)
		if got := parseCode(doc, 0); got != CodeMalformed {
			t.Errorf("%s: code %q", name, got)
		}
	}
	// Syntax-level defects.
	for name, text := range map[string]string{
		"not an object":    `[]`,
		"duplicate member": `{"base_currency":"EUR","base_currency":"EUR"}`,
		"trailing data":    `{} {}`,
	} {
		if _, err := Parse([]byte(text), 0, SupportedMinor); specenc.CodeOf(err) != CodeMalformed {
			t.Errorf("%s: %v", name, err)
		}
	}
	// An unsafe integer: written by hand, because Go's encoder would round-trip it exactly.
	doc := roundTrip(t, fixtureDoc(t, 0))
	rows(doc, "user_accounts")[0].(map[string]any)["opening_balance_minor"] = json.Number("9007199254740993")
	if got := parseCode(doc, 0); got != CodeMalformed {
		t.Errorf("unsafe integer: %q", got)
	}
}

func TestMinorRule(t *testing.T) {
	doc11 := fixtureDoc(t, 1)
	// A 1.0 reader reads a 1.1 document: the receipt tables are ignored and not loaded.
	c, err := Parse(marshal(t, doc11), 1, 0)
	if err != nil || len(c.Tables) != 9 || c.Tables["receipts"] != nil {
		t.Fatalf("1.0 reader of 1.1: %v %d", err, len(c.Tables))
	}
	// An unknown top-level member and an unknown table under a higher minor are ignored.
	doc := roundTrip(t, doc11)
	doc["future"] = []any{1}
	doc["tables"].(map[string]any)["future_table"] = []any{map[string]any{"x": 1}}
	if _, err := Parse(marshal(t, doc), 7, 1); err != nil {
		t.Errorf("higher minor with extra members: %v", err)
	}
	// Under a known minor the same extras are rejected.
	if _, err := Parse(marshal(t, doc), 1, 1); specenc.CodeOf(err) != CodeMalformed {
		t.Errorf("extras under a known minor: %v", err)
	}
	// A known table is still strict under a higher minor.
	rows(doc, "tags")[0].(map[string]any)["extra"] = 1
	if _, err := Parse(marshal(t, doc), 7, 1); specenc.CodeOf(err) != CodeMalformed {
		t.Errorf("strict known table: %v", err)
	}
	// A 1.0 header must not carry the receipt tables.
	if _, err := Parse(marshal(t, doc11), 0, 1); specenc.CodeOf(err) != CodeMalformed {
		t.Errorf("1.1 content with a 1.0 header: %v", err)
	}
	// A required table is still required under a higher minor.
	delete(doc["tables"].(map[string]any), "tags")
	delete(doc, "tables")
	if _, err := Parse(marshal(t, doc), 7, 1); specenc.CodeOf(err) != CodeMalformed {
		t.Errorf("missing tables member: %v", err)
	}
}

func constraintOf(t *testing.T, doc map[string]any) *specenc.Error {
	t.Helper()
	c, err := Parse(marshal(t, doc), 1, SupportedMinor)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	err = Load(c)
	var e *specenc.Error
	if !errors.As(err, &e) {
		t.Fatalf("load error = %v", err)
	}

	return e
}

func TestLoadReportsTableAndRow(t *testing.T) {
	cases := map[string]struct {
		mutate func(map[string]any)
		table  string
		row    int
	}{
		"CHECK": {func(d map[string]any) {
			rows(d, "ledger_entries")[7].(map[string]any)["amount_minor"] = 0
		}, "ledger_entries", 7},
		"UNIQUE": {func(d map[string]any) {
			rows(d, "categories")[5].(map[string]any)["normalized_name"] = rows(d, "categories")[2].(map[string]any)["normalized_name"]
		}, "categories", 5},
		"CHECK on text": {func(d map[string]any) {
			rows(d, "payees")[4].(map[string]any)["name"] = ""
		}, "payees", 4},
		"CHECK across columns": {func(d map[string]any) {
			rows(d, "transactions")[3].(map[string]any)["type"] = "transfer"
		}, "transactions", 3},
		"foreign key": {func(d map[string]any) {
			rows(d, "ledger_entries")[9].(map[string]any)["ledger_account_id"] = "NO-SUCH-LEDGER-ACCOUNT"
		}, "ledger_entries", 9},
		"foreign key in a 1.1 table": {func(d map[string]any) {
			rows(d, "receipt_lines")[1].(map[string]any)["category_id"] = "NO-SUCH-CATEGORY"
		}, "receipt_lines", 1},
		"type": {func(d map[string]any) {
			rows(d, "tags")[1].(map[string]any)["is_archived"] = 2
		}, "tags", 1},
	}
	for name, c := range cases {
		doc := roundTrip(t, fixtureDoc(t, 1))
		c.mutate(doc)
		e := constraintOf(t, doc)
		if e.Code != CodeConstraint || e.Table != c.table || e.Row != c.row {
			t.Errorf("%s: got %s %s row %d, want %s row %d", name, e.Code, e.Table, e.Row, c.table, c.row)
		}
	}
}

func TestAnchorMismatchIsExact(t *testing.T) {
	c, err := Parse(marshal(t, fixtureDoc(t, 0)), 0, SupportedMinor)
	if err != nil {
		t.Fatal(err)
	}
	// One October 2026 expense: raise its category entry by one cent. Only that category and month differ.
	tx := c.Tables["transactions"]
	var id string
	for _, r := range tx {
		if r[1] == "expense" && r[2].(string) >= "2026-10-01" && r[9] != nil {
			id = r[0].(string)

			break
		}
	}
	changed := false
	for _, r := range c.Tables["ledger_entries"] {
		if r[1] == id && r[3] == "debit" {
			r[4] = r[4].(int64) + 1
			changed = true

			break
		}
	}
	if !changed {
		t.Fatal("no entry to change")
	}
	m := CompareAnchors(c.Anchors, ComputeAnchors(c))
	if len(m) != 1 || m[0].Kind != "category" || m[0].Month != "2026-10" {
		t.Errorf("mismatches = %+v", m)
	}
	// An account mismatch: lower a shipped balance, and drop a shipped category row.
	c2, _ := Parse(marshal(t, fixtureDoc(t, 0)), 0, SupportedMinor)
	shipped := c2.Anchors
	shipped.AccountBalances = append([]AccountBalance(nil), shipped.AccountBalances...)
	shipped.AccountBalances[1].BalanceMinor--
	shipped.CategoryMonths = shipped.CategoryMonths[1:]
	got := CompareAnchors(shipped, ComputeAnchors(c2))
	if len(got) != 2 || got[0].Kind != "account" || got[1].Kind != "category" {
		t.Errorf("mismatches = %+v", got)
	}
}
