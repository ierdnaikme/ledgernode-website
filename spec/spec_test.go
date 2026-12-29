package spec_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

type column struct {
	name     string
	typ      string
	nullable bool
}

type table struct {
	since   string
	columns []column
}

func read(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(name) //nolint:gosec // fixed names in this directory
	if err != nil {
		t.Fatal(err)
	}

	return string(data)
}

// section returns the text from the heading line up to the next heading of the same or a higher
// level, or the end of the document.
func section(t *testing.T, doc, heading string) string {
	t.Helper()
	level := strings.SplitN(heading, " ", 2)[0]
	start := strings.Index(doc, "\n"+heading+"\n")
	if start < 0 {
		t.Fatalf("no heading %q", heading)
	}
	rest := doc[start+len(heading)+2:]
	end := len(rest)
	for _, line := range strings.SplitAfter(rest, "\n") {
		if strings.HasPrefix(line, "#") && len(strings.SplitN(line, " ", 2)[0]) <= len(level) {
			end = strings.Index(rest, line)

			break
		}
	}

	return rest[:end]
}

var columnRow = regexp.MustCompile("^\\| `([a-z_]+)` \\| (1\\.[0-5]) \\| `([a-z_]+)` \\| (TEXT|INTEGER) \\| (yes|no) \\|$")

// mirrorTable parses the table in mirror.md section 4, in document order.
func mirrorTable(t *testing.T) (map[string]*table, []string) {
	t.Helper()
	tables := map[string]*table{}
	var order []string
	for _, line := range strings.Split(section(t, read(t, "mirror.md"), "## 4. Frozen tables and columns"), "\n") {
		if !strings.HasPrefix(line, "| `") {
			continue
		}
		m := columnRow.FindStringSubmatch(line)
		if m == nil {
			t.Fatalf("bad table row: %s", line)
		}
		tb, ok := tables[m[1]]
		if !ok {
			tb = &table{since: m[2]}
			tables[m[1]] = tb
			order = append(order, m[1])
		}
		if tb.since != m[2] {
			t.Errorf("%s: mixed since values", m[1])
		}
		tb.columns = append(tb.columns, column{m[3], m[4], m[5] == "yes"})
	}
	if len(tables) != 17 {
		t.Fatalf("mirror.md lists %d tables, want 17", len(tables))
	}

	return tables, order
}

func TestSchemaEqualsMirrorTable(t *testing.T) {
	tables, _ := mirrorTable(t)
	var raw struct {
		Schema string `json:"$schema"`
		Defs   map[string]json.RawMessage
	}
	var whole map[string]json.RawMessage
	if err := json.Unmarshal([]byte(read(t, "mirror-schema-v1.json")), &whole); err != nil {
		t.Fatal(err)
	}
	if string(whole["$schema"]) != `"https://json-schema.org/draft/2020-12/schema"` {
		t.Errorf("$schema is %s", whole["$schema"])
	}
	if err := json.Unmarshal(whole["$defs"], &raw.Defs); err != nil {
		t.Fatal(err)
	}
	var rows map[string]struct {
		Required   []string                  `json:"required"`
		Extra      bool                      `json:"additionalProperties"`
		Since      int                       `json:"x-since-minor"`
		Properties map[string]map[string]any `json:"properties"`
	}
	if err := json.Unmarshal(raw.Defs["rows"], &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != len(tables) {
		t.Errorf("schema has %d row definitions, mirror.md has %d tables", len(rows), len(tables))
	}
	for name, tb := range tables {
		def, ok := rows[name]
		if !ok {
			t.Errorf("schema lacks table %s", name)

			continue
		}
		var want []string
		for _, c := range tb.columns {
			want = append(want, c.name)
		}
		if !reflect.DeepEqual(def.Required, want) {
			t.Errorf("%s: required %v, want %v", name, def.Required, want)
		}
		if def.Extra || len(def.Properties) != len(want) {
			t.Errorf("%s: row must be closed with %d properties", name, len(want))
		}
		if def.Since != int(tb.since[2]-'0') {
			t.Errorf("%s: x-since-minor %d, mirror.md says %s", name, def.Since, tb.since)
		}
		for _, c := range tb.columns {
			p := def.Properties[c.name]
			if p == nil {
				t.Errorf("%s.%s missing from schema", name, c.name)

				continue
			}
			base := map[string]string{"TEXT": "string", "INTEGER": "integer"}[c.typ]
			got := p["type"]
			if c.nullable {
				if !reflect.DeepEqual(got, []any{base, "null"}) {
					t.Errorf("%s.%s: type %v, want nullable %s", name, c.name, got, base)
				}
			} else if got != base {
				t.Errorf("%s.%s: type %v, want %s", name, c.name, got, base)
			}
		}
	}

	// The 1.0, 1.1, 1.2, 1.3, 1.4 and 1.5 top-level member and table sets.
	var content map[string]struct {
		Required   []string `json:"required"`
		Properties struct {
			Tables struct {
				Required []string `json:"required"`
			} `json:"tables"`
		} `json:"properties"`
	}
	contentDefs := map[string]json.RawMessage{}
	for _, k := range []string{"content_1_0", "content_1_1", "content_1_2", "content_1_3", "content_1_4", "content_1_5"} {
		contentDefs[k] = raw.Defs[k]
	}
	b, _ := json.Marshal(contentDefs)
	if err := json.Unmarshal(b, &content); err != nil {
		t.Fatal(err)
	}
	top := []string{"anchors", "base_currency", "interface_language", "tables"}
	topWithInbox := []string{"anchors", "base_currency", "inbox", "interface_language", "tables"}
	minors := map[string]string{
		"content_1_0": "1.0", "content_1_1": "1.1", "content_1_2": "1.2",
		"content_1_3": "1.3", "content_1_4": "1.4", "content_1_5": "1.5",
	}
	for key, minor := range minors {
		wantTop := top
		if minor >= "1.2" {
			wantTop = topWithInbox
		}
		if !reflect.DeepEqual(content[key].Required, wantTop) {
			t.Errorf("%s: top-level members %v, want %v", key, content[key].Required, wantTop)
		}
		var want []string
		for name, tb := range tables {
			if tb.since <= minor {
				want = append(want, name)
			}
		}
		sort.Strings(want)
		var tableProps struct {
			Properties struct {
				Tables struct {
					Properties map[string]json.RawMessage `json:"properties"`
				} `json:"tables"`
			} `json:"properties"`
		}
		if err := json.Unmarshal(contentDefs[key], &tableProps); err != nil {
			t.Fatal(err)
		}
		var got []string
		for n := range tableProps.Properties.Tables.Properties {
			got = append(got, n)
		}
		sort.Strings(got)
		if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(content[key].Properties.Tables.Required, want) {
			t.Errorf("%s: tables %v, want %v", key, got, want)
		}
	}

	checkInboxSchema(t, raw.Defs)
}

// constantsRow returns the backticked names of the Constants row that starts with label.
func constantsRow(t *testing.T, doc, label string) []string {
	t.Helper()
	name := regexp.MustCompile("`([^`]+)`")
	for _, line := range strings.Split(section(t, doc, "## Constants"), "\n") {
		if strings.HasPrefix(line, "| "+label+" |") {
			var out []string
			cells := strings.Split(line, "|")
			for _, m := range name.FindAllStringSubmatch(cells[2], -1) {
				out = append(out, m[1])
			}

			return out
		}
	}
	t.Fatalf("no Constants row %q", label)

	return nil
}

// checkInboxSchema compares the 1.2 inbox definitions with the members mirror.md lists.
func checkInboxSchema(t *testing.T, defs map[string]json.RawMessage) {
	t.Helper()
	doc := read(t, "mirror.md")
	var inbox, outcome struct {
		Required []string                   `json:"required"`
		Extra    bool                       `json:"additionalProperties"`
		Props    map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(defs["inbox"], &inbox); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(defs["outcome"], &outcome); err != nil {
		t.Fatal(err)
	}
	for label, def := range map[string][]string{"`inbox` members": inbox.Required, "`outcomes` row members": outcome.Required} {
		want := constantsRow(t, doc, label)
		if !reflect.DeepEqual(def, want) {
			t.Errorf("%s: schema requires %v, mirror.md lists %v", label, def, want)
		}
	}
	if inbox.Extra || outcome.Extra || len(inbox.Props) != len(inbox.Required) || len(outcome.Props) != len(outcome.Required) {
		t.Error("the inbox and outcome definitions must be closed")
	}
	var properties struct {
		Outcome struct {
			Enum []string `json:"enum"`
		} `json:"outcome"`
	}
	if err := json.Unmarshal(outcome.Props["outcome"], &properties.Outcome); err != nil {
		t.Fatal(err)
	}
	if want := constantsRow(t, doc, "`outcome`"); !reflect.DeepEqual(properties.Outcome.Enum, want) {
		t.Errorf("outcome enum %v, mirror.md lists %v", properties.Outcome.Enum, want)
	}
}

var ddlColumn = regexp.MustCompile(`^    ([a-z_]+) (TEXT|INTEGER)\b`)

func TestReferenceDDLEqualsMirrorTable(t *testing.T) {
	tables, order := mirrorTable(t)
	ddl := section(t, read(t, "mirror.md"), "## 5. Reference DDL")
	got := map[string][]string{}
	var current string
	var created []string
	for _, line := range strings.Split(ddl, "\n") {
		if rest, ok := strings.CutPrefix(line, "CREATE TABLE "); ok {
			current = strings.Fields(rest)[0]
			created = append(created, current)

			continue
		}
		if m := ddlColumn.FindStringSubmatch(line); m != nil && current != "" {
			got[current] = append(got[current], m[1])
		}
	}
	if !reflect.DeepEqual(created, order) {
		t.Errorf("DDL creates %v, table lists %v", created, order)
	}
	for name, tb := range tables {
		var want []string
		for _, c := range tb.columns {
			want = append(want, c.name)
		}
		if !reflect.DeepEqual(got[name], want) {
			t.Errorf("%s: DDL columns %v, table %v", name, got[name], want)
		}
	}
	fence := ddl[strings.Index(ddl, "```sql"):]
	if strings.Contains(fence, "source_text") {
		t.Error("the DDL must not contain source_text")
	}
}

var constantsDocs = []string{"conventions.md", "web-pair.md", "envelope.md", "mirror.md", "api.md", "inbox.md"}

func TestEachDocumentHasOneConstantsTable(t *testing.T) {
	for _, name := range constantsDocs {
		doc := read(t, name)
		if n := strings.Count(doc, "\n## Constants\n"); n != 1 {
			t.Errorf("%s has %d Constants headings, want 1", name, n)

			continue
		}
		rows := 0
		tables := 0
		inTable := false
		for _, line := range strings.Split(section(t, doc, "## Constants"), "\n") {
			isRow := strings.HasPrefix(line, "|")
			if isRow && !inTable {
				tables++
			}
			inTable = isRow
			if isRow && !strings.HasPrefix(line, "|---") {
				rows++
			}
		}
		if tables != 1 || rows < 3 {
			t.Errorf("%s: Constants has %d tables and %d rows (header included)", name, tables, rows)
		}
	}
}

var domainString = regexp.MustCompile(`LNWEB[A-Za-z0-9_/-]*[A-Za-z0-9]`)

func TestDomainStringsAreListedOnceInConventions(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	conventions := section(t, read(t, "conventions.md"), "## Constants")
	listed := map[string]int{}
	for _, line := range strings.Split(conventions, "\n") {
		cells := strings.Split(line, "|")
		if len(cells) > 2 && strings.HasPrefix(strings.TrimSpace(cells[1]), "`") {
			listed[strings.Trim(strings.TrimSpace(cells[1]), "`")]++
		}
	}
	if len(listed) != 19 {
		t.Errorf("conventions lists %d domain strings, want 19", len(listed))
	}
	for s, n := range listed {
		if n != 1 {
			t.Errorf("%s listed %d times", s, n)
		}
	}
	usedElsewhere := map[string]bool{}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".md") {
			continue
		}
		for _, s := range domainString.FindAllString(read(t, e.Name()), -1) {
			if listed[s] == 0 {
				t.Errorf("%s uses %q, which conventions.md does not list", e.Name(), s)
			}
			if e.Name() != "conventions.md" {
				usedElsewhere[s] = true
			}
		}
	}
	for s := range listed {
		if !usedElsewhere[s] {
			t.Errorf("%s is listed but no other document uses it", s)
		}
	}
}

func TestReadmeListsOpenItemsAtTheEnd(t *testing.T) {
	doc := read(t, "README.md")
	i := strings.Index(doc, "\n## Specification decisions\n")
	if i < 0 {
		t.Fatal("README.md has no specification decisions section")
	}
	if strings.Contains(doc[i+1:], "\n## ") && strings.Count(doc[i:], "\n## ") != 1 {
		t.Error("the decided-items section is not last")
	}
	if n := len(regexp.MustCompile(`(?m)^[0-9]+\. \*\*`).FindAllString(doc[i:], -1)); n < 7 {
		t.Errorf("only %d open items", n)
	}
	if !strings.Contains(doc, "Status: frozen.") {
		t.Error("README.md must say the spec is frozen")
	}
}

func TestAPIErrorVectorsEqualAPIDoc(t *testing.T) {
	var f struct {
		Errors []struct {
			Status int    `json:"status"`
			Code   string `json:"code"`
		} `json:"errors"`
		Reasons     []string `json:"invalid_envelope_reasons"`
		ItemReasons []string `json:"invalid_item_reasons"`
	}
	if err := json.Unmarshal([]byte(read(t, "vectors/api-errors-v1.json")), &f); err != nil {
		t.Fatal(err)
	}
	doc := read(t, "api.md")
	code := regexp.MustCompile("`([a-z_]+)`")
	var fromDoc []string
	for _, line := range strings.Split(doc, "\n") {
		if strings.HasPrefix(line, "| Error codes |") {
			for _, m := range code.FindAllStringSubmatch(line, -1) {
				fromDoc = append(fromDoc, m[1])
			}
		}
	}
	var fromVectors []string
	for _, e := range f.Errors {
		fromVectors = append(fromVectors, e.Code)
		// The status of each code appears in section 3 on a row that starts with that status.
		found := false
		for _, line := range strings.Split(doc, "\n") {
			if strings.HasPrefix(line, "| "+strconv.Itoa(e.Status)+" |") && strings.Contains(line, "`"+e.Code+"`") {
				found = true
			}
		}
		if !found {
			t.Errorf("api.md does not list %s under %d", e.Code, e.Status)
		}
	}
	sort.Strings(fromDoc)
	sort.Strings(fromVectors)
	if !reflect.DeepEqual(fromDoc, fromVectors) {
		t.Errorf("api.md lists %v, the vectors %v", fromDoc, fromVectors)
	}
	// The reasons are the envelope codes api.md names for steps 1 to 5.
	envelope := read(t, "envelope.md")
	for _, r := range f.Reasons {
		if !strings.Contains(envelope, "`"+r+"`") || !strings.Contains(doc, "`"+r+"`") {
			t.Errorf("reason %s is missing from envelope.md or api.md", r)
		}
	}
	// The item reasons are the codes inbox.md names for steps 1 to 5.
	inbox := read(t, "inbox.md")
	if len(f.ItemReasons) != 8 {
		t.Errorf("%d item reasons, want 8", len(f.ItemReasons))
	}
	for _, r := range f.ItemReasons {
		if !strings.Contains(inbox, "`"+r+"`") || !strings.Contains(doc, "`"+r+"`") {
			t.Errorf("reason %s is missing from inbox.md or api.md", r)
		}
	}
}

// routeCell finds the backticked "METHOD /path" at the start of a route table row.
var routeCell = regexp.MustCompile("^\\| `((?:GET|POST|PUT|DELETE|HEAD) /[^`]*)` \\|")

// TestRouteTableEqualsConstants checks that api.md lists the same routes, in the same order and
// with the same spelling of path parameters, in section 1 and in its Constants table.
func TestRouteTableEqualsConstants(t *testing.T) {
	doc := read(t, "api.md")
	var fromTable []string
	for _, line := range strings.Split(section(t, doc, "## 1. Routes"), "\n") {
		if m := routeCell.FindStringSubmatch(line); m != nil {
			fromTable = append(fromTable, m[1])
		}
	}
	var fromConstants []string
	for _, line := range strings.Split(section(t, doc, "## Constants"), "\n") {
		if strings.HasPrefix(line, "| Routes |") {
			for _, m := range regexp.MustCompile("`([^`]+)`").FindAllStringSubmatch(strings.Split(line, "|")[2], -1) {
				fromConstants = append(fromConstants, m[1])
			}
		}
	}
	if len(fromTable) < 19 {
		t.Fatalf("section 1 lists only %d routes", len(fromTable))
	}
	if !reflect.DeepEqual(fromTable, fromConstants) {
		t.Errorf("section 1 lists %v, the Constants table lists %v", fromTable, fromConstants)
	}
	seen := map[string]bool{}
	for _, route := range fromTable {
		if seen[route] {
			t.Errorf("route %s is listed twice", route)
		}
		seen[route] = true
	}
	if strings.Contains(doc, "Reserved for Phase 2") {
		t.Error("api.md still has the reserved-routes paragraph")
	}
}

// phase1Vectors are the SHA-256 of every vector file Phase 1 froze, as they are on main (taken with
// git show main:spec/vectors/<file>). Phase 2 only adds files, except api-errors-v1.json, which gains
// the new error codes and so is the one Phase 1 file not pinned. A change to a pinned file means
// an implementation was made to pass by editing a vector.
var phase1Vectors = map[string]string{
	"claim-v1.json":             "12502f68c328816b4eeb3ea64eda57e2202e061b6a630fb36dff58c4a3e048cf",
	"envelope-v1.json":          "0f1f4e7de8d787518660e6eea852ad2f068d3a25aa8bb6b158c300e62169d6b6",
	"hpke-v1.json":              "90a6e0bd8303fd67df5f269bebd45cd41ca65a179661d08c7139931d96aea2bf",
	"keys.json":                 "e7522d57b037a4b6749c32e77de674b79b0928e7f44fbeeff119e3cb8c590eee",
	"mirror-1.0.json":           "758efde8d81b128eecbc2f206d1576a97e25aabfcf260bb40bf8387bf27686c2",
	"mirror-1.1.json":           "692d6ed9b313d50fe2f8b43442e7db1caf8233091cdb642d9407fc086ffe0ced",
	"mirror-rejections-v1.json": "189b15cad6e6eadc7860435c3188d58ea22427a4d239583cfafd96c74377754d",
	"pair-v1.json":              "2f7382b8a79a965d352bc0ace54f81f1940b63ba3a471fbb63eb72371478540f",
	"reports-v1.json":           "a28cb49b2419c8789380506c2f54f4c1a28980cf2182b0a8474f152a4ffe538a",
}

// phase2Vectors are the SHA-256 of every vector file Phase 2 added, and of api-errors-v1.json as
// Phase 2 left it, as they are on main. Phase 3 changes none of them.
var phase2Vectors = map[string]string{
	"api-errors-v1.json": "34735b9bdeb391efeb686dc69ecf5d88a5430ec81e2e933f5e89a606e8289061",
	"inbox-v1.json":      "e9d5b14d72db9f66115c1f8a23653ea570e75608ae1803083a9fef662d9047d3",
	// Re-pinned for the owner-approved erratum of 2026-12-02 (row keys 1 to 128 bytes, inbox.md):
	// the 65-byte rejection became 129 bytes and a 128-byte case was added.
	"proposal-v1.json":           "3b7b275d0a7fd02a19e1c6bc5237ed5a5f20675f30c1e3eed174a75145cf09b0",
	"currency-exponents-v1.json": "d0676e945a5dc471f400d34a0f978d5b857dbcc17e47ee9dc99a9e4fa7ff92e7",
	"mirror-1.2.json":            "5984d2affa064e98868856669344581796d5d97a15b4928c1aa5091a99c50297",
	"mirror-rejections-1.2.json": "d52cbedec7962370d7d4406a016156686dd27d68f8be59e855a54973cfd730ea",
}

// postPhase3Vectors are the SHA-256 of vector files added after Phase 3, frozen at their spec gate.
var postPhase3Vectors = map[string]string{
	"reports-payees-v1.json":     "8992c3fc44bf3bf082b2b2b5effe1e8bdc857e4affdaf6b5aa51fbdc929231a1",
	"mirror-1.5.json":            "f0445bc506a0372ddd62023ad45471fa2a70f9634bbea171379721550a59981e",
	"mirror-rejections-1.5.json": "5444393d6059d51e633ec92951356e888ec2be02f580cf0021e8e6c5ecdf8516",
}

func TestPhase1VectorsAreByteIdentical(t *testing.T) {
	for _, pins := range []map[string]string{phase1Vectors, phase2Vectors, postPhase3Vectors} {
		for name, want := range pins {
			sum := sha256.Sum256([]byte(read(t, "vectors/"+name)))
			if got := hex.EncodeToString(sum[:]); got != want {
				t.Errorf("%s changed: sha256 %s, pinned %s", name, got, want)
			}
		}
	}
	entries, err := os.ReadDir("vectors")
	if err != nil {
		t.Fatal(err)
	}
	// Phase 3 Part A adds three files and Part B one, and the withdrawn list adds one. README.md is the
	// one existing file that gains a section per new file.
	phase3 := map[string]bool{
		"proposal-changes-v1.json": true, "mirror-1.3.json": true, "mirror-rejections-1.3.json": true, "README.md": true,
		"file-v1.json": true, "withdraw-v1.json": true,
	}
	for _, e := range entries {
		_, pinned1 := phase1Vectors[e.Name()]
		_, pinned2 := phase2Vectors[e.Name()]
		_, pinnedPost3 := postPhase3Vectors[e.Name()]
		if !pinned1 && !pinned2 && !pinnedPost3 && !phase3[e.Name()] {
			t.Errorf("vectors/%s is neither pinned nor a known Phase 3 file", e.Name())
		}
	}
	for name := range phase3 {
		if _, err := os.Stat("vectors/" + name); err != nil {
			t.Errorf("vectors/%s is missing", name)
		}
	}
}
