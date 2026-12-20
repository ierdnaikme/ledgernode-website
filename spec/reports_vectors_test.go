package spec_test

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// reportCaseMembers are exactly the members of a case in vectors/reports-v1.json.
var reportCaseMembers = []string{
	"name", "file", "it", "report", "params", "ordered", "needs_receipt_tables", "derivation", "expected",
}

var (
	caseName      = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	registryName  = regexp.MustCompile(`(?m)^  ([A-Za-z0-9]+),$`)
	backtickToken = regexp.MustCompile("`([^`]+)`")
)

type reportVectors struct {
	Description string            `json:"description"`
	Mirror      string            `json:"mirror"`
	WithoutRcpt string            `json:"mirror_without_receipt_tables"`
	Cases       []json.RawMessage `json:"cases"`
}

type reportCase struct {
	Name       string          `json:"name"`
	File       string          `json:"file"`
	It         string          `json:"it"`
	Report     string          `json:"report"`
	Ordered    bool            `json:"ordered"`
	Receipts   bool            `json:"needs_receipt_tables"`
	Derivation string          `json:"derivation"`
	Params     json.RawMessage `json:"params"`
	Expected   json.RawMessage `json:"expected"`
}

// loadReportCases checks the shape of the file and returns its cases.
func loadReportCases(t *testing.T) []reportCase {
	t.Helper()
	text := read(t, "vectors/reports-v1.json")
	var top map[string]json.RawMessage
	if err := json.Unmarshal([]byte(text), &top); err != nil {
		t.Fatal(err)
	}
	var topKeys []string
	for k := range top {
		topKeys = append(topKeys, k)
	}
	sort.Strings(topKeys)
	if strings.Join(topKeys, ",") != "cases,description,mirror,mirror_without_receipt_tables" {
		t.Fatalf("top-level members are %v", topKeys)
	}
	var file reportVectors
	if err := json.Unmarshal([]byte(text), &file); err != nil {
		t.Fatal(err)
	}
	if file.Mirror != "mirror-1.1.json" || file.WithoutRcpt != "mirror-1.0.json" || file.Description == "" {
		t.Errorf("mirror members are %q and %q", file.Mirror, file.WithoutRcpt)
	}
	want := append([]string(nil), reportCaseMembers...)
	sort.Strings(want)
	var out []reportCase
	seen := map[string]bool{}
	for i, raw := range file.Cases {
		var members map[string]json.RawMessage
		if err := json.Unmarshal(raw, &members); err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		var got []string
		for k := range members {
			got = append(got, k)
		}
		sort.Strings(got)
		if strings.Join(got, ",") != strings.Join(want, ",") {
			t.Errorf("case %d has members %v, want %v", i, got, want)
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		var c reportCase
		if err := dec.Decode(&c); err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		if !caseName.MatchString(c.Name) {
			t.Errorf("case %d: bad name %q", i, c.Name)
		}
		if seen[c.Name] {
			t.Errorf("duplicate case name %q", c.Name)
		}
		seen[c.Name] = true
		if c.File == "" || c.It == "" || c.Derivation == "" {
			t.Errorf("%s: file, it and derivation must be set", c.Name)
		}
		if params := bytes.TrimSpace(c.Params); len(params) == 0 || params[0] != '{' {
			t.Errorf("%s: params is not an object: %s", c.Name, params)
		}
		out = append(out, c)
	}
	if len(out) == 0 {
		t.Fatal("no cases")
	}

	return out
}

func TestReportVectorsShape(t *testing.T) {
	loadReportCases(t)
}

// payeeReportCaseMembers are exactly the members of a case in vectors/reports-payees-v1.json.
var payeeReportCaseMembers = []string{
	"name", "report", "params", "ordered", "derivation", "expected",
}

// payeeReportNames maps each payee/YoY report name to its kebab-case prefix.
var payeeReportNames = map[string]string{
	"payeeActivity":                "payee-activity-",
	"withoutPayeeNetSpending":      "without-payee-net-spending-",
	"payeeMonthlyActivity":         "payee-monthly-activity-",
	"firstSpendingRecordDate":      "first-spending-record-date-",
	"yearOverYearCategoryActivity": "year-over-year-category-activity-",
	"payeeTransactions":            "payee-transactions-",
	"payeeSpending":                "payee-spending-",
	"payeeHistory":                 "payee-history-",
	"yearOverYear":                 "year-over-year-",
}

type payeeReportVectors struct {
	Description string            `json:"description"`
	Mirror      string            `json:"mirror"`
	Cases       []json.RawMessage `json:"cases"`
}

type payeeReportCase struct {
	Name       string          `json:"name"`
	Report     string          `json:"report"`
	Ordered    bool            `json:"ordered"`
	Derivation string          `json:"derivation"`
	Params     json.RawMessage `json:"params"`
	Expected   json.RawMessage `json:"expected"`
}

// loadPayeeReportCases checks the shape of reports-payees-v1.json and returns its cases.
func loadPayeeReportCases(t *testing.T) []payeeReportCase {
	t.Helper()
	text := read(t, "vectors/reports-payees-v1.json")
	var top map[string]json.RawMessage
	if err := json.Unmarshal([]byte(text), &top); err != nil {
		t.Fatal(err)
	}
	var topKeys []string
	for k := range top {
		topKeys = append(topKeys, k)
	}
	sort.Strings(topKeys)
	if strings.Join(topKeys, ",") != "cases,description,mirror" {
		t.Fatalf("top-level members are %v", topKeys)
	}
	var file payeeReportVectors
	if err := json.Unmarshal([]byte(text), &file); err != nil {
		t.Fatal(err)
	}
	if file.Mirror != "mirror-1.1.json" || file.Description == "" {
		t.Errorf("mirror is %q, description empty=%v", file.Mirror, file.Description == "")
	}
	want := append([]string(nil), payeeReportCaseMembers...)
	sort.Strings(want)
	var out []payeeReportCase
	seen := map[string]bool{}
	for i, raw := range file.Cases {
		var members map[string]json.RawMessage
		if err := json.Unmarshal(raw, &members); err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		var got []string
		for k := range members {
			got = append(got, k)
		}
		sort.Strings(got)
		if strings.Join(got, ",") != strings.Join(want, ",") {
			t.Errorf("case %d has members %v, want %v", i, got, want)
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		var c payeeReportCase
		if err := dec.Decode(&c); err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		if !caseName.MatchString(c.Name) {
			t.Errorf("case %d: bad name %q", i, c.Name)
		}
		if seen[c.Name] {
			t.Errorf("duplicate case name %q", c.Name)
		}
		seen[c.Name] = true
		prefix, ok := payeeReportNames[c.Report]
		if !ok {
			t.Errorf("%s: unknown report %q", c.Name, c.Report)
		} else if !strings.HasPrefix(c.Name, prefix) {
			t.Errorf("%s: name must start with %q for report %s", c.Name, prefix, c.Report)
		}
		if c.Derivation == "" {
			t.Errorf("%s: derivation must be set", c.Name)
		}
		if params := bytes.TrimSpace(c.Params); len(params) == 0 || params[0] != '{' {
			t.Errorf("%s: params is not an object: %s", c.Name, params)
		}
		out = append(out, c)
	}
	if len(out) == 0 {
		t.Fatal("no cases")
	}

	return out
}

func TestPayeeReportVectorsShape(t *testing.T) {
	loadPayeeReportCases(t)
}

func TestPayeeReportVectorsNameRegisteredReports(t *testing.T) {
	registry := registryReports(t)
	for _, c := range loadPayeeReportCases(t) {
		if !registry[c.Report] {
			t.Errorf("%s: report %q is not in registry.ts", c.Name, c.Report)
		}
	}
}

// registryReports returns the report names of the `registry` object in registry.ts.
func registryReports(t *testing.T) map[string]bool {
	t.Helper()
	text := read(t, "../web/src/reports/registry.ts")
	start := strings.Index(text, "export const registry = {\n")
	end := strings.Index(text, "} as const;")
	if start < 0 || end < start {
		t.Fatal("registry.ts has no registry object")
	}
	names := map[string]bool{}
	for _, m := range registryName.FindAllStringSubmatch(text[start:end], -1) {
		names[m[1]] = true
	}
	if len(names) == 0 {
		t.Fatal("no report names found in registry.ts")
	}

	return names
}

func TestReportVectorsNameRegisteredReportsAndPhase0Tests(t *testing.T) {
	registry := registryReports(t)
	for _, c := range loadReportCases(t) {
		if !registry[c.Report] {
			t.Errorf("%s: report %q is not in registry.ts", c.Name, c.Report)
		}
		if strings.HasPrefix(c.File, "prototype/reports/") {
			// The Phase 0 sources under prototype/reports were deleted in M10. M4 checked every case
			// against them (commit 2b716ea), and reports-v1.json and the README mapping table
			// preserve the result. Here the path only has to keep its shape.
			if !phase0Path.MatchString(c.File) {
				t.Errorf("%s: file %q is not a prototype/reports/<name>.test.ts path", c.Name, c.File)
			}
		} else if source := read(t, filepath.Join("..", c.File)); !strings.Contains(source, c.It) {
			t.Errorf("%s: %s has no test titled %q", c.Name, c.File, c.It)
		}
		if c.Receipts != (c.Report == "topProducts" || c.Report == "productPriceHistory") {
			t.Errorf("%s: needs_receipt_tables is %v for report %s", c.Name, c.Receipts, c.Report)
		}
	}
}

// phase0Path is the shape of a `file` value that names a deleted Phase 0 test.
var phase0Path = regexp.MustCompile(`^prototype/reports/[A-Za-z]+\.test\.ts$`)

type mappingRow struct {
	file, it, target string
}

// mappingTable parses the table in vectors/README.md, section "Report cases".
func mappingTable(t *testing.T) []mappingRow {
	t.Helper()
	var rows []mappingRow
	body := section(t, read(t, "vectors/README.md"), "## Report cases (`reports-v1.json`)")
	for _, line := range strings.Split(body, "\n") {
		if !strings.HasPrefix(line, "| `") {
			continue
		}
		cells := strings.Split(strings.TrimSuffix(strings.TrimPrefix(line, "|"), "|"), " | ")
		if len(cells) != 4 {
			t.Fatalf("mapping row has %d cells: %s", len(cells), line)
		}
		rows = append(rows, mappingRow{
			file:   strings.Trim(strings.TrimSpace(cells[0]), "`"),
			it:     strings.TrimSpace(cells[1]),
			target: strings.TrimSpace(cells[3]),
		})
	}
	if len(rows) == 0 {
		t.Fatal("no mapping rows")
	}

	return rows
}

func TestReportMappingTableNamesExistingCases(t *testing.T) {
	cases := map[string]bool{}
	for _, c := range loadReportCases(t) {
		cases[c.Name] = true
	}
	named := map[string]bool{}
	for _, row := range mappingTable(t) {
		if strings.HasPrefix(row.target, "`") {
			for _, m := range backtickToken.FindAllStringSubmatch(row.target, -1) {
				if !cases[m[1]] {
					t.Errorf("%s / %s: no case %q", row.file, row.it, m[1])
				}
				named[m[1]] = true
			}

			continue
		}
		if !strings.HasPrefix(row.target, "property: ") && !strings.HasPrefix(row.target, "helper: ") &&
			!strings.HasPrefix(row.target, "view: ") {
			t.Errorf("%s / %s: disposition %q is neither cases nor property, helper or view", row.file, row.it, row.target)
		}
		if strings.Contains(row.target, "`") {
			t.Errorf("%s / %s: a disposition that is not a case list must not use backticks", row.file, row.it)
		}
	}
	for name := range cases {
		if !named[name] {
			t.Errorf("case %q is not in the mapping table", name)
		}
	}
}

// TestReportMappingTableCoversEveryPhase0Test was deleted in M10 with its only input, the Phase 0
// sources under prototype/reports. M4 checked that every Phase 0 test had a row in the table and
// that every row named a real test (commit 2b716ea), and the README mapping table preserves the
// result. The checks that relate the table to the cases stay above.
