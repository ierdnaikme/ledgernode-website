package web

import (
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The spec-vectors fence (D7, replacing Phase 0's prototype fence). The vectors under spec/vectors
// are test data. They may be imported only from *.test.ts and *.test.tsx files, and from the
// test-only helpers listed below, which in turn only test files (or other helpers) may import. The
// production bundle then cannot contain a vector, and the second test builds it and checks.

// testHelpers are the non-test modules that import spec/ for tests. Each must be imported only from
// test files or from other helpers; TestSpecImportsStayInTests checks that.
var testHelpers = map[string]bool{
	"web/src/reports/fixture.ts": true,
}

// moduleSpecifier matches the quoted module of `import x from "m"`, `export * from "m"`,
// `import type ... from "m"`, a side-effect `import "m"` and a dynamic `import("m")`.
var moduleSpecifier = regexp.MustCompile(`(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']`)

var skipDirs = map[string]bool{".git": true, "node_modules": true, "vendor": true, "dist": true, "testdist": true}

func isTestFile(rel string) bool {
	return strings.HasSuffix(rel, ".test.ts") || strings.HasSuffix(rel, ".test.tsx")
}

func isTestSide(rel string) bool { return isTestFile(rel) || testHelpers[rel] }

// resolved returns the repository path (slash form, no extension) each relative import of source
// points to. A bare name is the vendor map's business and points nowhere in the repository.
func resolved(rel, source string) []string {
	var out []string
	for _, match := range moduleSpecifier.FindAllStringSubmatch(source, -1) {
		if !strings.HasPrefix(match[1], ".") {
			continue
		}
		out = append(out, path.Join(path.Dir(rel), match[1]))
	}

	return out
}

func stripExt(p string) string {
	for _, ext := range []string{".tsx", ".ts"} {
		if before, ok := strings.CutSuffix(p, ext); ok {
			return before
		}
	}

	return p
}

// fenceViolations checks the TypeScript files given as slash path -> source: spec/ is imported only
// from the test side, and a helper is imported only by the test side.
func fenceViolations(files map[string]string) []string {
	var problems []string
	helperByModule := map[string]string{}
	for helper := range testHelpers {
		helperByModule[stripExt(helper)] = helper
	}
	for rel, source := range files {
		for _, target := range resolved(rel, source) {
			if (target == "spec" || strings.HasPrefix(target, "spec/")) && !isTestSide(rel) {
				problems = append(problems, rel+" imports "+target+" but is not a test file or a listed test helper")
			}
			if helper, ok := helperByModule[stripExt(target)]; ok && !isTestSide(rel) {
				problems = append(problems, rel+" imports the test helper "+helper)
			}
		}
	}

	return problems
}

func typeScriptFiles(t *testing.T) map[string]string {
	t.Helper()
	root := ".."
	files := map[string]string{}
	err := filepath.WalkDir(root, func(p string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if p != root && skipDirs[entry.Name()] {
				return filepath.SkipDir
			}

			return nil
		}
		if !strings.HasSuffix(p, ".ts") && !strings.HasSuffix(p, ".tsx") {
			return nil
		}
		data, readErr := os.ReadFile(p) //nolint:gosec // walking the repository
		if readErr != nil {
			return readErr
		}
		rel, _ := filepath.Rel(root, p)
		files[filepath.ToSlash(rel)] = string(data)

		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	return files
}

func TestSpecImportsStayInTests(t *testing.T) {
	files := typeScriptFiles(t)
	for helper := range testHelpers {
		if _, ok := files[helper]; !ok {
			t.Fatalf("the listed test helper %s does not exist: update testHelpers", helper)
		}
	}
	// The walk must see the importers, or the fence would pass on an empty set.
	imported := 0
	for rel, source := range files {
		for _, target := range resolved(rel, source) {
			if strings.HasPrefix(target, "spec/vectors/") {
				imported++
			}
		}
	}
	if imported == 0 {
		t.Fatal("no file imports spec/vectors: the walk is wrong")
	}
	for _, problem := range fenceViolations(files) {
		t.Errorf("fence broken: %s", problem)
	}
}

func TestFenceDetectsEveryImportForm(t *testing.T) {
	forms := map[string]string{
		"static":          `import { x } from "../../../spec/vectors/keys.json";`,
		"type":            `import type { X } from "../../../spec/vectors/keys.json";`,
		"export from":     `export { x } from "../../../spec/vectors/keys.json";`,
		"export star":     `export * from '../../../spec/vectors/keys.json';`,
		"side effect":     `import "../../../spec/vectors/keys.json";`,
		"dynamic":         `const m = await import("../../../spec/vectors/keys.json");`,
		"multi line":      "import {\n  a,\n  b,\n} from\n  \"../../../spec/vectors/keys.json\";",
		"other spec file": `import m from "../../../spec/mirror-schema-v1.json";`,
	}
	for name, source := range forms {
		if len(fenceViolations(map[string]string{"web/src/app/Other.tsx": source})) == 0 {
			t.Errorf("%s: not detected", name)
		}
	}
	allowed := map[string]string{
		"web/src/a/x.test.ts":        `import k from "../../../spec/vectors/keys.json"; import { f } from "../reports/fixture";`,
		"web/src/b/y.test.tsx":       `import k from "../../../spec/vectors/keys.json";`,
		"web/src/reports/fixture.ts": `import k from "../../../spec/vectors/keys.json";`,
	}
	if problems := fenceViolations(allowed); len(problems) != 0 {
		t.Errorf("allowed imports were flagged: %v", problems)
	}
	helperImport := map[string]string{"web/src/app/App.tsx": `import { fixtureClient } from "../reports/fixture";`}
	if len(fenceViolations(helperImport)) == 0 {
		t.Error("a production file importing a test helper was not flagged")
	}
	clean := map[string]string{"web/src/a.ts": `import { y } from "./b"; import { p } from "preact";`}
	if problems := fenceViolations(clean); len(problems) != 0 {
		t.Errorf("clean file flagged: %v", problems)
	}
}

// TestProductionBundleHasNoTestOnlyModule builds the production bundle and looks for the markers of
// test-only code in every output file. The markers survive minification because they are strings:
//   - the vector keys' private scalars and the installation ID, read from spec/vectors/keys.json,
//     so any bundled vector or helper that carries them shows up;
//   - "__lnwebTestResults", the global the test runner publishes (runner.ts);
//   - the names of the test-only outputs, which must not exist: tests.js and its source map.
func TestProductionBundleHasNoTestOnlyModule(t *testing.T) {
	data, err := os.ReadFile("../spec/vectors/keys.json")
	if err != nil {
		t.Fatal(err)
	}
	markers := []string{"__lnwebTestResults"}
	scalar := regexp.MustCompile(`"private_scalar_hex":\s*"([0-9a-f]{64})"`)
	for _, m := range scalar.FindAllStringSubmatch(string(data), -1) {
		markers = append(markers, m[1])
	}
	var keys struct {
		InstallationID string `json:"installation_id"`
	}
	if err := json.Unmarshal(data, &keys); err != nil || keys.InstallationID == "" {
		t.Fatalf("read the installation ID: %v", err)
	}
	markers = append(markers, keys.InstallationID)
	if len(markers) < 4 {
		t.Fatalf("too few markers: %v", markers)
	}

	// Positive control: the test bundle does carry every marker, so a pass below means something.
	testOut := filepath.Join(t.TempDir(), "testdist")
	control := exec.CommandContext( //nolint:gosec // fixed arguments; only the output directory varies
		t.Context(), "go", "run", "./cmd/webbuild", "--tests", "--out", testOut)
	control.Dir = ".."
	if combined, err := control.CombinedOutput(); err != nil {
		t.Fatalf("test build: %v\n%s", err, combined)
	}
	testBundle, err := os.ReadFile(filepath.Join(testOut, "tests.js")) //nolint:gosec // the build output
	if err != nil {
		t.Fatal(err)
	}
	for _, marker := range markers {
		if !strings.Contains(string(testBundle), marker) {
			t.Fatalf("the test bundle does not contain the marker %q: the marker proves nothing", marker)
		}
	}

	out := filepath.Join(t.TempDir(), "dist")
	command := exec.CommandContext(t.Context(), "go", "run", "./cmd/webbuild", "--out", out) //nolint:gosec // fixed arguments
	command.Dir = ".."
	if combined, err := command.CombinedOutput(); err != nil {
		t.Fatalf("production build: %v\n%s", err, combined)
	}
	scanned := 0
	err = filepath.WalkDir(out, func(p string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		name := entry.Name()
		if name == "tests.js" || name == "tests.js.map" || strings.HasSuffix(name, ".test.js") {
			t.Errorf("test-only output in the production bundle: %s", p)
		}
		if strings.HasSuffix(name, ".wasm") {
			return nil
		}
		content, readErr := os.ReadFile(p) //nolint:gosec // the build output
		if readErr != nil {
			return readErr
		}
		scanned++
		for _, marker := range markers {
			if strings.Contains(string(content), marker) {
				t.Errorf("%s contains the test-only marker %q", p, marker)
			}
		}

		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if scanned < 3 {
		t.Fatalf("scanned only %d files: the walk is wrong", scanned)
	}
}
