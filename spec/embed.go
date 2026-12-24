// Package spec embeds the machine-read parts of the spec documents, so that Go code reads
// mirror.md and mirror-schema-v1.json and never holds a second copy of them.
package spec

import (
	_ "embed" // for the go:embed directives below
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// MirrorMD is the text of mirror.md.
//
//go:embed mirror.md
var MirrorMD string

// MirrorSchemaJSON is the text of mirror-schema-v1.json.
//
//go:embed mirror-schema-v1.json
var MirrorSchemaJSON []byte

// Column is one row of the frozen-columns table in mirror.md.
type Column struct {
	Table    string
	Since    int // the minor that added the table: 0 for 1.0, 1 for 1.1, 3 for 1.3, 4 for 1.4, 5 for 1.5
	Name     string
	Type     string // TEXT or INTEGER
	Nullable bool
}

var columnRow = regexp.MustCompile("^\\| `([a-z_]+)` \\| 1\\.([0-5]) \\| `([a-z_]+)` \\| (TEXT|INTEGER) \\| (yes|no) \\|$")

// section returns the text under a "## " heading, up to the next "## " heading.
func section(doc, heading string) (string, error) {
	start := strings.Index(doc, "\n"+heading+"\n")
	if start < 0 {
		return "", fmt.Errorf("spec: no heading %q", heading)
	}
	rest := doc[start+len(heading)+2:]
	if end := strings.Index(rest, "\n## "); end >= 0 {
		rest = rest[:end]
	}

	return rest, nil
}

// FrozenColumns reads the table in mirror.md section 4, in document order.
func FrozenColumns() ([]Column, error) {
	text, err := section(MirrorMD, "## 4. Frozen tables and columns")
	if err != nil {
		return nil, err
	}
	var out []Column
	for _, line := range strings.Split(text, "\n") {
		if !strings.HasPrefix(line, "| `") {
			continue
		}
		m := columnRow.FindStringSubmatch(line)
		if m == nil {
			return nil, fmt.Errorf("spec: bad column row %q", line)
		}
		out = append(out, Column{Table: m[1], Since: int(m[2][0] - '0'), Name: m[3], Type: m[4], Nullable: m[5] == "yes"})
	}
	if len(out) == 0 {
		return nil, errors.New("spec: no columns")
	}

	return out, nil
}

// TableDDL is the DDL of one table: its CREATE TABLE and the unique indexes that follow it.
type TableDDL struct {
	Table string
	SQL   string
}

// ReferenceDDL reads the SQL block of mirror.md section 5, one entry per table, in creation order
// (parents first).
func ReferenceDDL() ([]TableDDL, error) {
	text, err := section(MirrorMD, "## 5. Reference DDL")
	if err != nil {
		return nil, err
	}
	_, after, ok := strings.Cut(text, "```sql\n")
	if !ok {
		return nil, errors.New("spec: no sql block")
	}
	block, _, ok := strings.Cut(after, "```")
	if !ok {
		return nil, errors.New("spec: unterminated sql block")
	}
	var out []TableDDL
	for _, line := range strings.SplitAfter(block, "\n") {
		if rest, ok := strings.CutPrefix(line, "CREATE TABLE "); ok {
			out = append(out, TableDDL{Table: strings.Fields(rest)[0]})
		}
		if len(out) > 0 {
			out[len(out)-1].SQL += line
		}
	}
	if len(out) == 0 {
		return nil, errors.New("spec: no tables in the DDL")
	}

	return out, nil
}
