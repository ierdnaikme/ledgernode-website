package main

import (
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

const (
	testsEntryName      = "ln-web-tests-entry"
	testsEntryNamespace = "ln-web-tests"
	testsPageModule     = "web/src/test/page.ts"
)

// testRoots are the directories searched for *.test.ts and *.test.tsx files.
var testRoots = []string{"web/src"}

// discoverTests returns the absolute paths of every test file, in sorted order.
func discoverTests(root string) ([]string, error) {
	var found []string
	for _, dir := range testRoots {
		start := filepath.Join(root, filepath.FromSlash(dir))
		err := filepath.WalkDir(start, func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if !entry.IsDir() && isTestFile(entry.Name()) {
				found = append(found, path)
			}

			return nil
		})
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return nil, fmt.Errorf("find tests in %s: %w", dir, err)
		}
	}

	return found, nil
}

func isTestFile(name string) bool {
	return strings.HasSuffix(name, ".test.ts") || strings.HasSuffix(name, ".test.tsx")
}

// testsEntrySource is the generated entry: import the page and every test file, then start.
// Imports are hoisted, so every test is registered before start runs.
func testsEntrySource(root string, testFiles []string) string {
	var source strings.Builder
	fmt.Fprintf(&source, "import { start } from %q;\n", filepath.Join(root, filepath.FromSlash(testsPageModule)))
	for _, file := range testFiles {
		fmt.Fprintf(&source, "import %q;\n", file)
	}
	source.WriteString("await start();\n")

	return source.String()
}

// testsEntryPlugin provides the generated entry as a virtual module.
func testsEntryPlugin(root string, testFiles []string) api.Plugin {
	return api.Plugin{
		Name: "tests-entry",
		Setup: func(build api.PluginBuild) {
			build.OnResolve(api.OnResolveOptions{Filter: "^" + testsEntryName + "$"}, func(api.OnResolveArgs) (api.OnResolveResult, error) {
				return api.OnResolveResult{Path: testsEntryName, Namespace: testsEntryNamespace}, nil
			})
			build.OnLoad(api.OnLoadOptions{Filter: ".*", Namespace: testsEntryNamespace}, func(api.OnLoadArgs) (api.OnLoadResult, error) {
				contents := testsEntrySource(root, testFiles)

				return api.OnLoadResult{Contents: &contents, ResolveDir: root, Loader: api.LoaderTS}, nil
			})
		},
	}
}
