// Command webbuild bundles the browser application into web/dist with esbuild.
//
// It is the only place esbuild is used; the lnweb server does not import it.
package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/evanw/esbuild/pkg/api"
)

const (
	modulePath  = "github.com/ierdnaikme/ledgernode-website"
	keepName    = ".keep"
	sqliteAlias = "./sqlite/index.mjs"
)

// aliases maps each bare import to its vendored file, relative to web/vendor.
var aliases = map[string]string{
	"preact":               "preact/dist/preact.mjs",
	"preact/hooks":         "preact/hooks/dist/hooks.mjs",
	"preact/jsx-runtime":   "preact/jsx-runtime/dist/jsxRuntime.mjs",
	"@preact/signals":      "preact-signals/dist/signals.mjs",
	"@preact/signals-core": "preact-signals-core/dist/signals-core.mjs",
	"echarts":              "echarts/dist/echarts.esm.min.mjs",
	"uqr":                  "uqr/dist/index.mjs",
}

// sqliteImport is left external: sqlite3.wasm is found beside the module with import.meta.url.
const sqliteImport = "@sqlite.org/sqlite-wasm"

type options struct {
	// Root is the repository root, which holds web/.
	Root string
	// OutDir is where the build is written.
	OutDir string
	// Watch rebuilds on change, unminified with linked sourcemaps, until ctx ends.
	Watch bool
	// Tests builds the browser test bundle (tests.js, worker.js, sqlite/, index.html) instead of
	// the application: unminified, with linked sourcemaps.
	Tests  bool
	Stdout io.Writer
	Stderr io.Writer
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	err := runCommand(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "webbuild: %v\n", err)
		os.Exit(1)
	}
}

func runCommand(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("webbuild", flag.ContinueOnError)
	flags.SetOutput(stderr)
	watch := flags.Bool("watch", false, "rebuild on change (unminified, with sourcemaps) until interrupted")
	tests := flags.Bool("tests", false, "build the browser test bundle (default output web/testdist) instead of the application")
	outFlag := flags.String("out", "", "output directory, which is emptied first (default web/dist, or web/testdist with --tests)")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("webbuild accepts no positional arguments")
	}
	workingDir, err := os.Getwd()
	if err != nil {
		return err
	}
	root, err := findRoot(workingDir)
	if err != nil {
		return err
	}
	if *tests && *watch {
		return errors.New("--tests and --watch cannot be combined")
	}
	outDir := filepath.Join(root, "web", "dist")
	if *tests {
		outDir = filepath.Join(root, "web", "testdist")
	}
	if *outFlag != "" {
		if outDir, err = filepath.Abs(*outFlag); err != nil {
			return err
		}
	}
	start := time.Now()
	err = build(ctx, options{
		Root: root, OutDir: outDir, Watch: *watch, Tests: *tests, Stdout: stdout, Stderr: stderr,
	})
	if err == nil && !*watch {
		_, _ = fmt.Fprintf(stdout, "built %s in %s\n", outDir, time.Since(start).Round(time.Millisecond))
	}

	return err
}

// findRoot walks up from dir to the directory whose go.mod declares this module.
func findRoot(dir string) (string, error) {
	for {
		data, err := os.ReadFile(filepath.Join(dir, "go.mod")) //nolint:gosec // path built from the working directory
		if err == nil && bytes.Contains(data, []byte("module "+modulePath+"\n")) {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("no go.mod for module %s found above the working directory", modulePath)
		}
		dir = parent
	}
}

// build bundles the application into opts.OutDir. In production it fails on any esbuild error or
// warning. In watch mode it runs until ctx ends.
func build(ctx context.Context, opts options) error {
	if opts.Stdout == nil {
		opts.Stdout = io.Discard
	}
	if opts.Stderr == nil {
		opts.Stderr = io.Discard
	}
	if err := checkOutDir(opts.Root, opts.OutDir); err != nil {
		return err
	}
	if err := cleanOutDir(opts.OutDir); err != nil {
		return err
	}
	buildOptions, err := esbuildOptions(opts)
	if err != nil {
		return err
	}
	if opts.Watch {
		return watchBuild(ctx, opts, buildOptions)
	}

	result := api.Build(buildOptions)
	if len(result.Errors) > 0 {
		return fmt.Errorf("esbuild reported %d error(s)", len(result.Errors))
	}
	if len(result.Warnings) > 0 {
		return fmt.Errorf("esbuild reported %d warning(s); warnings fail the build", len(result.Warnings))
	}

	return copyStatic(opts)
}

func watchBuild(ctx context.Context, opts options, buildOptions api.BuildOptions) error {
	buildOptions.Plugins = append(buildOptions.Plugins, api.Plugin{
		Name: "copy-static",
		Setup: func(build api.PluginBuild) {
			build.OnEnd(func(result *api.BuildResult) (api.OnEndResult, error) {
				if len(result.Errors) > 0 {
					return api.OnEndResult{}, nil
				}
				if err := copyStatic(opts); err != nil {
					return api.OnEndResult{}, err
				}
				_, _ = fmt.Fprintln(opts.Stdout, "webbuild: rebuilt")

				return api.OnEndResult{}, nil
			})
		},
	})
	buildContext, contextErr := api.Context(buildOptions)
	if contextErr != nil {
		return fmt.Errorf("esbuild reported %d error(s)", len(contextErr.Errors))
	}
	defer buildContext.Dispose()
	if err := buildContext.Watch(api.WatchOptions{}); err != nil {
		return fmt.Errorf("watch: %w", err)
	}
	_, _ = fmt.Fprintln(opts.Stdout, "webbuild: watching (index.html is re-copied on the next rebuild); Ctrl-C to stop")
	<-ctx.Done()

	return nil
}

func esbuildOptions(opts options) (api.BuildOptions, error) {
	web := filepath.Join(opts.Root, "web")
	entryPoints := []api.EntryPoint{
		{InputPath: filepath.Join(web, "src", "main.tsx"), OutputPath: "main"},
		{InputPath: filepath.Join(web, "src", "worker.ts"), OutputPath: "worker"},
	}
	plugins := []api.Plugin{specFencePlugin(opts.Root, opts.Tests), aliasPlugin(filepath.Join(web, "vendor"))}
	if opts.Tests {
		testFiles, err := discoverTests(opts.Root)
		if err != nil {
			return api.BuildOptions{}, err
		}
		entryPoints[0] = api.EntryPoint{InputPath: testsEntryName, OutputPath: "tests"}
		// The entry plugin must come first: the alias plugin rejects unknown bare names.
		plugins = append([]api.Plugin{testsEntryPlugin(opts.Root, testFiles)}, plugins...)
	}
	buildOptions := api.BuildOptions{
		EntryPointsAdvanced: entryPoints,
		Outdir:              opts.OutDir,
		AbsWorkingDir:       opts.Root,
		Bundle:              true,
		Format:              api.FormatESModule,
		Platform:            api.PlatformBrowser,
		Target:              api.ES2023,
		JSX:                 api.JSXAutomatic,
		JSXImportSource:     "preact",
		Charset:             api.CharsetUTF8,
		LegalComments:       api.LegalCommentsLinked,
		Write:               true,
		LogLevel:            api.LogLevelWarning,
		Plugins:             plugins,
	}
	if opts.Watch || opts.Tests {
		buildOptions.Sourcemap = api.SourceMapLinked
	} else {
		buildOptions.MinifyWhitespace = true
		buildOptions.MinifyIdentifiers = true
		buildOptions.MinifySyntax = true
	}

	return buildOptions, nil
}

// aliasPlugin resolves every bare import from a fixed map. An unknown bare import fails the build
// instead of resolving somewhere unexpected.
func aliasPlugin(vendorDir string) api.Plugin {
	return api.Plugin{
		Name: "vendor-alias",
		Setup: func(build api.PluginBuild) {
			// Bare names start with neither "." nor "/".
			build.OnResolve(api.OnResolveOptions{Filter: `^[^./]`}, func(args api.OnResolveArgs) (api.OnResolveResult, error) {
				if args.Path == sqliteImport {
					return api.OnResolveResult{Path: sqliteAlias, External: true}, nil
				}
				target, ok := aliases[args.Path]
				if !ok {
					return api.OnResolveResult{}, fmt.Errorf("bare import %q is not in the vendor map (imported from %s)", args.Path, args.Importer)
				}

				return api.OnResolveResult{Path: filepath.Join(vendorDir, filepath.FromSlash(target))}, nil
			})
		},
	}
}

// checkOutDir refuses an output directory that is the repository or one of its parents, because
// the build empties it.
func checkOutDir(root, outDir string) error {
	relative, err := filepath.Rel(outDir, root)
	if err != nil {
		return err
	}
	if relative == "." || !strings.HasPrefix(relative, "..") {
		return fmt.Errorf("refusing to empty %s: it contains the repository", outDir)
	}

	return nil
}

// cleanOutDir removes everything in dir except the tracked placeholder, creating dir if needed.
func cleanOutDir(dir string) error {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.Name() == keepName {
			continue
		}
		if err := os.RemoveAll(filepath.Join(dir, entry.Name())); err != nil {
			return err
		}
	}

	return nil
}

// copyStatic copies the page and the SQLite module and wasm next to the bundles.
func copyStatic(opts options) error {
	web := filepath.Join(opts.Root, "web")
	page := filepath.Join(web, "index.html")
	if opts.Tests {
		page = filepath.Join(web, "src", "test", "index.html")
	}
	sqliteDir := filepath.Join(web, "vendor", "sqlite-wasm", "dist")
	copies := [][2]string{
		{page, filepath.Join(opts.OutDir, "index.html")},
		{filepath.Join(sqliteDir, "index.mjs"), filepath.Join(opts.OutDir, "sqlite", "index.mjs")},
		{filepath.Join(sqliteDir, "sqlite3.wasm"), filepath.Join(opts.OutDir, "sqlite", "sqlite3.wasm")},
	}
	for _, pair := range copies {
		if err := copyFile(pair[0], pair[1]); err != nil {
			return err
		}
	}

	return nil
}

func copyFile(from, to string) error {
	data, err := os.ReadFile(from) //nolint:gosec // fixed paths under the repository
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(to), 0o750); err != nil {
		return err
	}
	if err := os.WriteFile(to, data, 0o600); err != nil { //nolint:gosec // fixed paths under the build output
		return fmt.Errorf("write %s: %w", strings.TrimPrefix(to, "/"), err)
	}

	return nil
}
