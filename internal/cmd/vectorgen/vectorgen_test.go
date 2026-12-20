package main

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

const committed = "../../../spec/vectors"

// The committed vectors are what the generator writes, byte for byte, and a second run is identical.
func TestGenerationIsDeterministicAndCommitted(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	if err := generate(first); err != nil {
		t.Fatal(err)
	}
	if err := generate(second); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(first)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 18 {
		t.Errorf("%d files generated, want 18", len(entries))
	}
	var total int
	for _, e := range entries {
		a := read(t, filepath.Join(first, e.Name()))
		total += len(a)
		if !bytes.Equal(a, read(t, filepath.Join(second, e.Name()))) {
			t.Errorf("%s: two runs differ", e.Name())
		}
		if !bytes.Equal(a, read(t, filepath.Join(committed, e.Name()))) {
			t.Errorf("%s: spec/vectors is stale; run go run ./internal/cmd/vectorgen", e.Name())
		}
	}
	if total > 3<<20 {
		t.Errorf("the vectors are %d bytes, over 3 MiB", total)
	}
	// Files that must not be in the output: reports-v1.json is written by hand.
	if _, err := os.Stat(filepath.Join(first, "reports-v1.json")); err == nil {
		t.Error("vectorgen must not write reports-v1.json")
	}
}

func read(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path) //nolint:gosec // test paths
	if err != nil {
		t.Fatal(err)
	}

	return b
}

// apiErrorTable equals the codes and statuses that spec/api.md lists, in section 3 and in its
// Constants table.
func TestAPIErrorTableEqualsTheSpec(t *testing.T) {
	doc := string(read(t, "../../../spec/api.md"))
	code := regexp.MustCompile("`([a-z_]+)`")
	want := map[string]int{}
	for _, e := range apiErrorTable {
		want[e.Code] = e.Status
	}
	// Section 3: "| 401 | `unauthorized`, `unknown_device`, ... |"
	section := doc[strings.Index(doc, "The closed set of codes:"):]
	section = section[:strings.Index(section, "`spec/vectors/api-errors-v1.json`")]
	got := map[string]int{}
	for _, line := range strings.Split(section, "\n") {
		cells := strings.Split(line, "|")
		if len(cells) < 3 {
			continue
		}
		status, err := strconv.Atoi(strings.TrimSpace(cells[1]))
		if err != nil {
			continue
		}
		for _, m := range code.FindAllStringSubmatch(cells[2], -1) {
			got[m[1]] = status
		}
	}
	if !equalMaps(got, want) {
		t.Errorf("section 3 lists %v, the table has %v", got, want)
	}
	// Constants: "| Error codes | `bad_request`, ... |"
	var constants []string
	for _, line := range strings.Split(doc, "\n") {
		if strings.HasPrefix(line, "| Error codes |") {
			for _, m := range code.FindAllStringSubmatch(line, -1) {
				constants = append(constants, m[1])
			}
		}
	}
	var table []string
	for c := range want {
		table = append(table, c)
	}
	sort.Strings(constants)
	sort.Strings(table)
	if strings.Join(constants, ",") != strings.Join(table, ",") {
		t.Errorf("the Constants table lists %v, the table has %v", constants, table)
	}
}

func equalMaps(a, b map[string]int) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}

	return true
}
