package main

import (
	"fmt"
	"path/filepath"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

// specFencePlugin keeps spec/ out of the browser bundle. The frozen spec holds the vectors, which
// only tests read: a --tests build may import a .json file directly inside spec/vectors/ (esbuild's
// JSON loader reads it), and every other import that resolves into spec/ fails, as does any such
// import in a production build.
func specFencePlugin(root string, tests bool) api.Plugin {
	specDir := realPath(filepath.Join(root, "spec"))
	vectorsDir := filepath.Join(specDir, "vectors")

	return api.Plugin{
		Name: "spec-fence",
		Setup: func(build api.PluginBuild) {
			// Relative and absolute paths. Bare names are the alias plugin's business.
			build.OnResolve(api.OnResolveOptions{Filter: `^[./]`}, func(args api.OnResolveArgs) (api.OnResolveResult, error) {
				target := args.Path
				if !filepath.IsAbs(target) {
					target = filepath.Join(args.ResolveDir, filepath.FromSlash(target))
				}
				// esbuild may hand over a symlink-resolved directory, as on macOS temp dirs.
				target = filepath.Join(realPath(filepath.Dir(target)), filepath.Base(target))
				if !isInside(specDir, target) {
					return api.OnResolveResult{}, nil
				}
				if !tests {
					return api.OnResolveResult{}, fmt.Errorf("%q imports from spec/, which production builds must not bundle (imported from %s)", args.Path, args.Importer)
				}
				if filepath.Dir(target) != vectorsDir || filepath.Ext(target) != ".json" {
					return api.OnResolveResult{}, fmt.Errorf("%q: test builds may import only spec/vectors/*.json (imported from %s)", args.Path, args.Importer)
				}

				return api.OnResolveResult{}, nil
			})
		},
	}
}

// isInside reports whether path is dir or lies below it.
func isInside(dir, path string) bool {
	relative, err := filepath.Rel(dir, path)

	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

// realPath resolves symlinks in path as far as the path exists.
func realPath(path string) string {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return resolved
	}

	return filepath.Clean(path)
}
