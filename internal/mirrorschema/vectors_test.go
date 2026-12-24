package mirrorschema

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// These tests read spec/vectors on their own. They do not call the generator.

func loadVector(t *testing.T, name string, into any) {
	t.Helper()
	b, err := os.ReadFile("../../spec/vectors/" + name) //nolint:gosec // fixed test paths
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, into); err != nil {
		t.Fatal(err)
	}
}

type mirrorVector struct {
	Minor     int                       `json:"mirror_schema_minor"`
	RowCounts map[string]int            `json:"row_counts"`
	Selection map[string]map[string]int `json:"selection"`
	Content   json.RawMessage           `json:"content"`
}

func TestMirrorFixtures(t *testing.T) {
	for name, wantTables := range map[string]int{"mirror-1.0.json": 9, "mirror-1.1.json": 12, "mirror-1.2.json": 12} {
		var v mirrorVector
		loadVector(t, name, &v)
		c, err := Parse(v.Content, v.Minor, SupportedMinor)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if err := Load(c); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		counts := map[string]int{}
		for table, rows := range c.Tables {
			counts[table] = len(rows)
		}
		if len(counts) != wantTables || !reflect.DeepEqual(counts, v.RowCounts) {
			t.Errorf("%s: counts %v, file says %v", name, counts, v.RowCounts)
		}
		if m := CompareAnchors(c.Anchors, ComputeAnchors(c)); len(m) != 0 {
			t.Errorf("%s: anchors %v", name, m)
		}
		if c.InterfaceLanguage != "en" || !reflect.DeepEqual(c.Anchors.Months, []string{"2026-07", "2026-08", "2026-09", "2026-10"}) {
			t.Errorf("%s: language or months", name)
		}
		checkRowOrder(t, name, c)
		checkSelection(t, name, c, v)
		checkFixtureFeatures(t, name, c)
	}
}

// Rows are in the order of the UTF-8 bytes of the primary key (Go compares strings bytewise).
func checkRowOrder(t *testing.T, name string, c *Content) {
	t.Helper()
	for _, tb := range Tables() {
		rows := c.Tables[tb.Name]
		key := func(r []any) string {
			switch tb.Name {
			case "transaction_tags":
				return r[0].(string) + "\x00" + r[1].(string)
			case "receipt_product_memories":
				return r[0].(string)
			default:
				return r[0].(string)
			}
		}
		if !sort.SliceIsSorted(rows, func(i, j int) bool { return key(rows[i]) < key(rows[j]) }) {
			t.Errorf("%s: %s is not in primary key order", name, tb.Name)
		}
	}
}

// The selection rules: every shipped payee is referenced or a merge target (so the unreferenced one
// was dropped), the merge chain is complete, and every shipped product memory is used by a line.
func checkSelection(t *testing.T, name string, c *Content, v mirrorVector) {
	t.Helper()
	payees := map[string][]any{}
	for _, r := range c.Tables["payees"] {
		payees[r[0].(string)] = r
	}
	wanted := map[string]bool{}
	for _, r := range c.Tables["transactions"] {
		for id, ok := r[10], r[10] != nil; ok; {
			s := id.(string)
			wanted[s] = true
			p, found := payees[s]
			if !found {
				t.Errorf("%s: payee %s is referenced but not shipped", name, s)

				break
			}
			id, ok = p[4], p[4] != nil
		}
	}
	if len(wanted) != len(payees) {
		t.Errorf("%s: %d payees shipped, %d needed", name, len(payees), len(wanted))
	}
	if v.Selection["payees"]["dropped"] < 1 {
		t.Errorf("%s: the fixture drops no payee", name)
	}
	if v.Selection["payees"]["in_ledger"]-v.Selection["payees"]["dropped"] != len(payees) {
		t.Errorf("%s: selection numbers do not add up", name)
	}
	chain := 0
	for _, p := range payees {
		if p[4] != nil {
			chain++
		}
	}
	if chain < 2 {
		t.Errorf("%s: the fixture has no merge chain (%d merged payees)", name, chain)
	}
	if v.Minor >= 1 {
		used := map[string]bool{}
		for _, l := range c.Tables["receipt_lines"] {
			used[l[4].(string)] = true
		}
		for _, m := range c.Tables["receipt_product_memories"] {
			if !used[m[0].(string)] {
				t.Errorf("%s: memory %v is shipped but no line uses it", name, m[0])
			}
		}
		if v.Selection["receipt_product_memories"]["dropped"] < 1 {
			t.Errorf("%s: the fixture drops no product memory", name)
		}
	}
}

func checkFixtureFeatures(t *testing.T, name string, c *Content) {
	t.Helper()
	nulls, nonASCII := 0, 0
	for _, rows := range c.Tables {
		for _, r := range rows {
			for _, cell := range r {
				if cell == nil {
					nulls++
				}
				if s, ok := cell.(string); ok && strings.ContainsFunc(s, func(r rune) bool { return r > 127 }) {
					nonASCII++
				}
			}
		}
	}
	if nulls == 0 || nonASCII == 0 {
		t.Errorf("%s: %d null cells, %d non-ASCII text cells", name, nulls, nonASCII)
	}
}

type rejectionVector struct {
	Name        string          `json:"name"`
	HeaderMinor int             `json:"header_minor"`
	ReaderMinor int             `json:"reader_minor"`
	Content     json.RawMessage `json:"content"`
	ContentText string          `json:"content_text"`
	Expect      struct {
		OK        bool           `json:"ok"`
		Code      string         `json:"code"`
		Table     string         `json:"table"`
		Row       *int           `json:"row"`
		RowCounts map[string]int `json:"row_counts"`
	} `json:"expect"`
}

func TestMirrorRejectionVectors(t *testing.T) {
	codes := checkRejectionFile(t, "mirror-rejections-v1.json", 40)
	if codes[CodeMalformed] < 20 || codes[CodeConstraint] < 8 {
		t.Errorf("codes covered: %v", codes)
	}
}

// The 1.2 cases: the shape of the inbox member and the minor rule around it.
func TestMirror12RejectionVectors(t *testing.T) {
	codes := checkRejectionFile(t, "mirror-rejections-1.2.json", 35)
	if codes[CodeMalformed] < 30 {
		t.Errorf("codes covered: %v", codes)
	}
}

// mirror-1.2.json is mirror-1.1.json plus the inbox: the same tables and anchors, so every report
// vector that holds on 1.1 holds on 1.2. The browser's report tests run on it in M9.
func TestMirror12IsMirror11PlusInbox(t *testing.T) {
	var v11, v12 mirrorVector
	loadVector(t, "mirror-1.1.json", &v11)
	loadVector(t, "mirror-1.2.json", &v12)
	var a, b map[string]json.RawMessage
	if err := json.Unmarshal(v11.Content, &a); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(v12.Content, &b); err != nil {
		t.Fatal(err)
	}
	if _, ok := b["inbox"]; !ok {
		t.Fatal("mirror-1.2.json has no inbox")
	}
	delete(b, "inbox")
	if len(a) != len(b) {
		t.Fatalf("top-level members: %d and %d", len(a), len(b))
	}
	for name, raw := range a {
		if string(raw) != string(b[name]) {
			t.Errorf("%s differs between 1.1 and 1.2", name)
		}
	}
	c, err := Parse(v12.Content, 2, SupportedMinor)
	if err != nil || c.Inbox == nil {
		t.Fatalf("Parse: %v", err)
	}
	if len(c.Inbox.Accepts) != 1 || c.Inbox.Accepts[0] != "transaction.create.v1" || len(c.Inbox.Outcomes) != 3 {
		t.Errorf("inbox = %+v", c.Inbox)
	}
	seen := map[string]bool{}
	for _, o := range c.Inbox.Outcomes {
		seen[o.Outcome] = true
	}
	if !seen[OutcomeApplied] || !seen[OutcomeDeclined] || !seen[OutcomeInvalid] {
		t.Errorf("outcomes: %v", seen)
	}
}

func checkRejectionFile(t *testing.T, name string, minCases int) map[string]int {
	t.Helper()
	var f struct {
		Cases []rejectionVector `json:"cases"`
	}
	loadVector(t, name, &f)
	if len(f.Cases) < minCases {
		t.Fatalf("%d cases", len(f.Cases))
	}
	codes := map[string]int{}
	for _, c := range f.Cases {
		data := []byte(c.ContentText)
		if c.Content != nil {
			data = c.Content
		}
		content, err := Parse(data, c.HeaderMinor, c.ReaderMinor)
		if err == nil {
			err = Load(content)
		}
		if c.Expect.OK {
			if err != nil {
				t.Errorf("%s: %v", c.Name, err)

				continue
			}
			counts := map[string]int{}
			for table, rows := range content.Tables {
				counts[table] = len(rows)
			}
			if !reflect.DeepEqual(counts, c.Expect.RowCounts) {
				t.Errorf("%s: counts %v, want %v", c.Name, counts, c.Expect.RowCounts)
			}

			continue
		}
		codes[c.Expect.Code]++
		var e *specenc.Error
		if !errors.As(err, &e) || e.Code != c.Expect.Code {
			t.Errorf("%s: %v, want %s", c.Name, err, c.Expect.Code)

			continue
		}
		if c.Expect.Table != "" && (e.Table != c.Expect.Table || c.Expect.Row == nil || e.Row != *c.Expect.Row) {
			t.Errorf("%s: %s row %d, want %s row %v", c.Name, e.Table, e.Row, c.Expect.Table, c.Expect.Row)
		}
	}

	return codes
}

// The 1.3 cases: the review-reason table and the minor rule around it.
func TestMirror13RejectionVectors(t *testing.T) {
	codes := checkRejectionFile(t, "mirror-rejections-1.3.json", 25)
	if codes[CodeMalformed] < 8 || codes[CodeConstraint] < 6 {
		t.Errorf("codes covered: %v", codes)
	}
}

// mirror-1.3.json has the tables and anchors of mirror-1.2.json, plus the review table and an inbox
// that lists the four kinds, so every report vector that holds on 1.1 and 1.2 holds on it.
func TestMirror13IsMirror12PlusReviewReasons(t *testing.T) {
	var v12, v13 mirrorVector
	loadVector(t, "mirror-1.2.json", &v12)
	loadVector(t, "mirror-1.3.json", &v13)
	var a, b map[string]json.RawMessage
	if err := json.Unmarshal(v12.Content, &a); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(v13.Content, &b); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"anchors", "base_currency", "interface_language"} {
		if string(a[name]) != string(b[name]) {
			t.Errorf("%s differs between 1.2 and 1.3", name)
		}
	}
	var ta, tb map[string]json.RawMessage
	if err := json.Unmarshal(a["tables"], &ta); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b["tables"], &tb); err != nil {
		t.Fatal(err)
	}
	if _, ok := tb[TableReviewReasons]; !ok || len(tb) != len(ta)+1 {
		t.Fatalf("1.3 tables: %d, 1.2 tables: %d", len(tb), len(ta))
	}
	for name, raw := range ta {
		if string(raw) != string(tb[name]) {
			t.Errorf("table %s differs between 1.2 and 1.3", name)
		}
	}
	c, err := Parse(v13.Content, 3, SupportedMinor)
	if err != nil || c.Inbox == nil {
		t.Fatalf("Parse: %v", err)
	}
	if err := Load(c); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(c.Inbox.Accepts) != 4 {
		t.Errorf("accepts = %v", c.Inbox.Accepts)
	}
	seen := map[string]bool{}
	for _, o := range c.Inbox.Outcomes {
		seen[o.Outcome] = true
	}
	if !seen[OutcomeApplied] || !seen[OutcomeConflicted] || !seen[OutcomeDeclined] || !seen[OutcomeInvalid] {
		t.Errorf("outcomes: %v", seen)
	}
	var unknown, dismissed bool
	for _, r := range c.Tables[TableReviewReasons] {
		unknown = unknown || !IsKnownReviewReason(r[1].(string))
		dismissed = dismissed || r[2] == ReviewDismissed
	}
	if len(c.Tables[TableReviewReasons]) != 5 || !unknown || !dismissed {
		t.Errorf("review rows: %d, unknown reason %v, dismissed %v", len(c.Tables[TableReviewReasons]), unknown, dismissed)
	}
	// A minor-2 reader ignores the table.
	old, err := Parse(v13.Content, 3, 2)
	if err != nil || len(old.Tables) != 12 {
		t.Errorf("minor-2 reader: %v", err)
	}
}

// The 1.5 cases: the reporting dates of 1.4, the product tables and the minor rule around them.
func TestMirror15RejectionVectors(t *testing.T) {
	codes := checkRejectionFile(t, "mirror-rejections-1.5.json", 40)
	if codes[CodeMalformed] < 13 || codes[CodeConstraint] < 15 {
		t.Errorf("codes covered: %v", codes)
	}
}

// mirror-1.5.json has everything of mirror-1.3.json, plus the reporting dates and the product tables.
func TestMirror15IsMirror13PlusTheNewTables(t *testing.T) {
	var v13, v15 mirrorVector
	loadVector(t, "mirror-1.3.json", &v13)
	loadVector(t, "mirror-1.5.json", &v15)
	c, err := Parse(v15.Content, v15.Minor, 5)
	if err != nil {
		t.Fatal(err)
	}
	if err := Load(c); err != nil {
		t.Fatal(err)
	}
	if m := CompareAnchors(c.Anchors, ComputeAnchors(c)); len(m) != 0 {
		t.Errorf("anchors %v", m)
	}
	checkRowOrder(t, "mirror-1.5.json", c)
	old, err := Parse(v13.Content, 3, 5)
	if err != nil {
		t.Fatal(err)
	}
	for name, rows := range old.Tables {
		if !reflect.DeepEqual(rows, c.Tables[name]) {
			t.Errorf("table %s differs between 1.3 and 1.5", name)
		}
	}
	if !reflect.DeepEqual(old.Anchors, c.Anchors) || !reflect.DeepEqual(old.Inbox, c.Inbox) {
		t.Error("the anchors or the inbox differ between 1.3 and 1.5")
	}
	counts := map[string]int{}
	for name, rows := range c.Tables {
		counts[name] = len(rows)
	}
	if len(counts) != 17 || !reflect.DeepEqual(counts, v15.RowCounts) {
		t.Errorf("counts %v, file says %v", counts, v15.RowCounts)
	}
	// Every shipped text is on a line, every product has a text, and one line has neither.
	products, printed := map[any]bool{}, map[any]bool{}
	for _, r := range c.Tables["receipt_lines"] {
		printed[r[4]] = true
	}
	for _, r := range c.Tables[TableProductTexts] {
		products[r[1]] = true
		if !printed[r[0]] {
			t.Errorf("no line prints %v", r[0])
		}
	}
	if len(products) != len(c.Tables[TableProducts]) || len(c.Tables[TableProductTexts]) >= len(printed) {
		t.Errorf("%d products with a text of %d, %d texts", len(products), len(c.Tables[TableProducts]), len(printed))
	}
}
