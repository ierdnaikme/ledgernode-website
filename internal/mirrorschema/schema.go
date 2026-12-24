// Package mirrorschema implements spec/mirror.md: the frozen tables and columns, strict validation
// of mirror content under the minor-version rule, loading the rows into SQLite with the reference
// DDL, and the anchors. It reads the columns and the DDL from the embedded spec, so mirror.md stays
// the single source.
package mirrorschema

import (
	"sync"

	"github.com/ierdnaikme/ledgernode-website/spec"
)

// SupportedMinor is the highest mirror schema minor this package reads.
const SupportedMinor = 5

// Column is a frozen column.
type Column struct {
	Name     string
	Integer  bool // INTEGER, otherwise TEXT
	Nullable bool
}

// Table is a frozen table. Since is the minor that added it.
type Table struct {
	Name    string
	Since   int
	Columns []Column
}

// Index returns the position of a column, or -1.
func (t Table) Index(name string) int {
	for i, c := range t.Columns {
		if c.Name == name {
			return i
		}
	}

	return -1
}

type schema struct {
	tables []Table
	byName map[string]Table
	err    error
}

var loadSchema = sync.OnceValue(func() schema {
	cols, err := spec.FrozenColumns()
	if err != nil {
		return schema{err: err}
	}
	var s schema
	s.byName = map[string]Table{}
	for _, c := range cols {
		if len(s.tables) == 0 || s.tables[len(s.tables)-1].Name != c.Table {
			s.tables = append(s.tables, Table{Name: c.Table, Since: c.Since})
		}
		t := &s.tables[len(s.tables)-1]
		t.Columns = append(t.Columns, Column{Name: c.Name, Integer: c.Type == "INTEGER", Nullable: c.Nullable})
	}
	for _, t := range s.tables {
		s.byName[t.Name] = t
	}

	return s
})

// Tables returns the frozen tables in the order of mirror.md section 4 (parents first). It panics
// if the embedded spec cannot be read, which a test catches.
func Tables() []Table {
	s := loadSchema()
	if s.err != nil {
		panic(s.err)
	}

	return s.tables
}

// TableByName returns a frozen table.
func TableByName(name string) (Table, bool) {
	t, ok := loadSchema().byName[name]

	return t, ok
}

// MinorWith returns the lowest minor whose tables include every known table that has names.
func MinorWith(has func(table string) bool) int {
	minor := 0
	for _, t := range Tables() {
		if has(t.Name) {
			minor = max(minor, t.Since)
		}
	}

	return minor
}

// TablesFor returns the tables defined up to and including a minor.
func TablesFor(minor int) []Table {
	var out []Table
	for _, t := range Tables() {
		if t.Since <= minor {
			out = append(out, t)
		}
	}

	return out
}
