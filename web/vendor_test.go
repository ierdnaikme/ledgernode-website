package web

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"sort"
	"strings"
	"testing"
	"testing/fstest"
)

const manifestName = "manifest.json"

type vendorManifest struct {
	Libraries []vendorLibrary `json:"libraries"`
}

type vendorLibrary struct {
	Name      string       `json:"name"`
	Version   string       `json:"version"`
	Source    string       `json:"source"`
	Integrity string       `json:"integrity"`
	Licence   string       `json:"licence"`
	Files     []vendorFile `json:"files"`
}

type vendorFile struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

// verifyVendor checks root (the contents of web/vendor) against its manifest and returns every
// problem it finds, sorted.
func verifyVendor(root fs.FS) []string {
	var problems []string

	raw, err := fs.ReadFile(root, manifestName)
	if err != nil {
		return []string{"cannot read " + manifestName + ": " + err.Error()}
	}

	var manifest vendorManifest
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&manifest); err != nil {
		return []string{"cannot parse " + manifestName + ": " + err.Error()}
	}
	if len(manifest.Libraries) == 0 {
		problems = append(problems, manifestName+" lists no libraries")
	}

	listed := make(map[string]bool)
	for _, lib := range manifest.Libraries {
		if lib.Name == "" || lib.Version == "" || lib.Source == "" || lib.Integrity == "" || lib.Licence == "" {
			problems = append(problems, fmt.Sprintf("library %q is missing a required field", lib.Name))
		}
		for _, file := range lib.Files {
			if !fs.ValidPath(file.Path) || file.Path == "." || strings.HasPrefix(file.Path, "/") {
				problems = append(problems, fmt.Sprintf("invalid path %q (must stay inside web/vendor)", file.Path))
				continue
			}
			if path.Clean(file.Path) != file.Path {
				problems = append(problems, fmt.Sprintf("path %q is not clean", file.Path))
				continue
			}
			if file.Path == manifestName {
				problems = append(problems, manifestName+" must not list itself")
				continue
			}
			if listed[file.Path] {
				problems = append(problems, fmt.Sprintf("duplicate path %q", file.Path))
				continue
			}
			listed[file.Path] = true

			data, err := fs.ReadFile(root, file.Path)
			if err != nil {
				problems = append(problems, fmt.Sprintf("listed file %q is missing on disk", file.Path))
				continue
			}
			sum := sha256.Sum256(data)
			if hex.EncodeToString(sum[:]) != file.SHA256 {
				problems = append(problems, fmt.Sprintf("hash mismatch for %q", file.Path))
			}
		}
	}

	walkErr := fs.WalkDir(root, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || name == manifestName {
			return nil
		}
		if !listed[name] {
			problems = append(problems, fmt.Sprintf("file %q is not in the manifest", name))
		}
		return nil
	})
	if walkErr != nil {
		problems = append(problems, "cannot walk vendor directory: "+walkErr.Error())
	}

	sort.Strings(problems)

	return problems
}

func TestVendorMatchesManifest(t *testing.T) {
	root, err := fs.Sub(os.DirFS("."), "vendor")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fs.Stat(root, manifestName); errors.Is(err, fs.ErrNotExist) {
		t.Fatal("web/vendor/manifest.json is missing; run scripts/vendor-fetch.sh")
	}

	for _, problem := range verifyVendor(root) {
		t.Error(problem)
	}
}

func hashOf(content string) string {
	sum := sha256.Sum256([]byte(content))

	return hex.EncodeToString(sum[:])
}

func manifestJSON(t *testing.T, files ...vendorFile) []byte {
	t.Helper()

	data, err := json.Marshal(vendorManifest{Libraries: []vendorLibrary{{
		Name: "lib", Version: "1.0.0", Source: "https://example.test/lib.tgz",
		Integrity: "sha512-x", Licence: "MIT", Files: files,
	}}})
	if err != nil {
		t.Fatal(err)
	}

	return data
}

func TestVerifyVendorDetectsProblems(t *testing.T) {
	good := vendorFile{Path: "lib/a.js", SHA256: hashOf("a")}

	tests := []struct {
		name string
		fsys fstest.MapFS
		want string // substring expected in a problem; empty means no problems
	}{
		{
			name: "consistent",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, good)},
				"lib/a.js":   {Data: []byte("a")},
			},
		},
		{
			name: "file on disk not in manifest",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, good)},
				"lib/a.js":   {Data: []byte("a")},
				"lib/b.js":   {Data: []byte("b")},
			},
			want: `file "lib/b.js" is not in the manifest`,
		},
		{
			name: "listed file missing",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, good)},
			},
			want: `listed file "lib/a.js" is missing on disk`,
		},
		{
			name: "hash differs",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, good)},
				"lib/a.js":   {Data: []byte("tampered")},
			},
			want: `hash mismatch for "lib/a.js"`,
		},
		{
			name: "duplicate path",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, good, good)},
				"lib/a.js":   {Data: []byte("a")},
			},
			want: `duplicate path "lib/a.js"`,
		},
		{
			name: "parent escape",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, vendorFile{Path: "../x.js", SHA256: hashOf("x")})},
			},
			want: `invalid path "../x.js"`,
		},
		{
			name: "absolute path",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, vendorFile{Path: "/etc/passwd", SHA256: hashOf("x")})},
			},
			want: `invalid path "/etc/passwd"`,
		},
		{
			name: "unclean path",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, vendorFile{Path: "lib/./a.js", SHA256: hashOf("a")})},
				"lib/a.js":   {Data: []byte("a")},
			},
			want: `invalid path "lib/./a.js"`,
		},
		{
			name: "manifest lists itself",
			fsys: fstest.MapFS{
				manifestName: {Data: manifestJSON(t, vendorFile{Path: manifestName, SHA256: hashOf("x")})},
			},
			want: "must not list itself",
		},
		{
			name: "unknown manifest field",
			fsys: fstest.MapFS{
				manifestName: {Data: []byte(`{"libraries":[],"extra":1}`)},
			},
			want: "cannot parse",
		},
		{
			name: "no manifest",
			fsys: fstest.MapFS{"lib/a.js": {Data: []byte("a")}},
			want: "cannot read",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			problems := verifyVendor(test.fsys)
			if test.want == "" {
				if len(problems) != 0 {
					t.Fatalf("unexpected problems: %v", problems)
				}

				return
			}
			for _, problem := range problems {
				if strings.Contains(problem, test.want) {
					return
				}
			}
			t.Fatalf("want a problem containing %q, got %v", test.want, problems)
		})
	}
}
