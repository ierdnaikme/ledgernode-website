package web

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/spec"
)

// tableSource matches one entry of the table list in web/src/spec/mirror.ts:
//
//	name: "x", since: 0, columns: `id name? count:int`
var tableSource = regexp.MustCompile("(?s)name:\\s*\"([a-z_]+)\",\\s*since:\\s*([0-4]),\\s*columns:\\s*`([^`]*)`")

// TestMirrorColumnsMatchTheSpec keeps the one TypeScript copy of the frozen columns equal to the
// table in spec/mirror.md section 4: same tables in the same order, same columns in the same order,
// same types and nullability.
func TestMirrorColumnsMatchTheSpec(t *testing.T) {
	source, err := os.ReadFile("src/spec/mirror.ts")
	if err != nil {
		t.Fatal(err)
	}
	var got []spec.Column
	for _, m := range tableSource.FindAllStringSubmatch(string(source), -1) {
		for _, token := range strings.Fields(m[3]) {
			column := spec.Column{Table: m[1], Since: int(m[2][0] - '0'), Type: "TEXT"}
			token, column.Nullable = strings.CutSuffix(token, "?")
			var integer bool
			column.Name, integer = strings.CutSuffix(token, ":int")
			if integer {
				column.Type = "INTEGER"
			}
			got = append(got, column)
		}
	}
	want, err := spec.FrozenColumns()
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(want) {
		t.Fatalf("mirror.ts lists %d columns, mirror.md section 4 lists %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("column %d: mirror.ts has %+v, mirror.md has %+v", i, got[i], want[i])
		}
	}
}
