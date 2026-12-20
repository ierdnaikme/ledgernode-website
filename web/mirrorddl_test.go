package web

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/spec"
)

var (
	ddlConstant = regexp.MustCompile("(?s)export const \\w+Ddl = `([^`]*)`")
	createTable = regexp.MustCompile(`^CREATE TABLE (\w+) `)
	lineComment = regexp.MustCompile(`--[^\n]*`)
	spaces      = regexp.MustCompile(`\s+`)
)

// statements splits DDL text into normalized statements: comments removed, whitespace collapsed.
func statements(text string) []string {
	var out []string
	for _, part := range strings.Split(lineComment.ReplaceAllString(text, ""), ";") {
		if statement := strings.TrimSpace(spaces.ReplaceAllString(part, " ")); statement != "" {
			out = append(out, statement)
		}
	}

	return out
}

// TestMirrorDDLMatchesTheSpec keeps web/src/mirror/schema.ts equal to the reference DDL of
// spec/mirror.md section 5: the same tables in the same order, each CREATE TABLE and each unique
// index identical after normalizing whitespace and comments. schema.ts may add non-unique indexes
// (the spec leaves them out, decided item 23) and nothing else.
func TestMirrorDDLMatchesTheSpec(t *testing.T) {
	source, err := os.ReadFile("src/mirror/schema.ts")
	if err != nil {
		t.Fatal(err)
	}
	want, err := spec.ReferenceDDL()
	if err != nil {
		t.Fatal(err)
	}
	constants := ddlConstant.FindAllStringSubmatch(string(source), -1)
	if len(constants) != len(want) {
		t.Fatalf("schema.ts has %d table constants, mirror.md section 5 has %d tables", len(constants), len(want))
	}
	for i, table := range want {
		var got []string
		name := ""
		for _, statement := range statements(constants[i][1]) {
			if m := createTable.FindStringSubmatch(statement); m != nil {
				name = m[1]
			}
			if strings.HasPrefix(statement, "CREATE INDEX ") {
				continue // a non-unique index: allowed
			}
			got = append(got, statement)
		}
		if name != table.Table {
			t.Errorf("table %d: schema.ts has %q, mirror.md has %q", i, name, table.Table)

			continue
		}
		expected := statements(table.SQL)
		if len(got) != len(expected) {
			t.Errorf("%s: schema.ts has %d statements, mirror.md has %d", name, len(got), len(expected))

			continue
		}
		for j := range expected {
			if got[j] != expected[j] {
				t.Errorf("%s statement %d differs:\n schema.ts: %s\n mirror.md: %s", name, j, got[j], expected[j])
			}
		}
	}
	if len(constants) == len(want) && !strings.Contains(string(source), "CREATE INDEX transactions_date") {
		t.Error("the test no longer sees schema.ts's non-unique indexes; check the test's assumptions")
	}
}
