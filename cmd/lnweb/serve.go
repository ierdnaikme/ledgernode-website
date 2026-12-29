package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/api"
	"github.com/ierdnaikme/ledgernode-website/internal/events"
	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/pairing"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
	"github.com/ierdnaikme/ledgernode-website/web"
)

const (
	defaultListenAddress     = "127.0.0.1:8080"
	shutdownGrace            = 5 * time.Second
	maxConcurrentConnections = 256
)

// chooseAssets returns the embedded build, or the --assets-dir directory. The flag is accepted
// only with a loopback listen address, checked here before anything else so it cannot regress if
// the listen rules change.
func chooseAssets(assetsDir, listenAddress string) (fs.FS, error) {
	if assetsDir == "" {
		return web.Dist(), nil
	}

	return openAssetsDir("--assets-dir", assetsDir, listenAddress)
}

// chooseTestAssets returns the --test-assets-dir directory, or nil when the flag is not given. It
// has the same rules as --assets-dir.
func chooseTestAssets(testAssetsDir, listenAddress string) (fs.FS, error) {
	if testAssetsDir == "" {
		return nil, nil //nolint:nilnil // nil means "no test bundle"
	}

	return openAssetsDir("--test-assets-dir", testAssetsDir, listenAddress)
}

func openAssetsDir(flagName, dir, listenAddress string) (fs.FS, error) {
	if err := httpx.ValidateLoopbackAddress(listenAddress); err != nil {
		return nil, fmt.Errorf("%s is accepted only with a loopback listen address: %w", flagName, err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", flagName, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%s %q is not a directory", flagName, dir)
	}

	return os.DirFS(dir), nil
}

func runServe(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	flags.SetOutput(stderr)
	listenAddress := flags.String("listen", defaultListenAddress, "loopback HTTP listen address, or unix:/path for a Unix socket that tailscale serve proxies to (needs --public-host)")
	assetsDir := flags.String("assets-dir", "", "serve the web build from this directory instead of the embedded one (development)")
	dataDir := flags.String("data-dir", "", "directory that holds lnweb.db (required; must exist)")
	testAssetsDir := flags.String("test-assets-dir", "", "serve the browser test bundle from this directory at /_tests/ (development)")
	publicFlag := flags.String("public-host", "", "DNS name the server is reached by through tailscale serve (for example mac.tailnet.ts.net); adds it to the Host allowlist")
	sidecarURL := flags.String("sidecar-health-url", "", "exit when this loopback URL stops accepting connections, so the restart policy rejoins a restarted Tailscale sidecar (deployment; off by default)")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("serve accepts no positional arguments")
	}
	publicHostGiven := false
	flags.Visit(func(f *flag.Flag) { publicHostGiven = publicHostGiven || f.Name == "public-host" })
	public := ""
	if publicHostGiven { // even an empty value is validated, and refused
		var err error
		if public, err = httpx.ValidatePublicHost(*publicFlag); err != nil {
			return err
		}
	}
	if public != "" && *assetsDir != "" {
		return errors.New("--assets-dir cannot be used with --public-host")
	}
	if public != "" && *testAssetsDir != "" {
		return errors.New("--test-assets-dir cannot be used with --public-host")
	}
	socketPath, onSocket := httpx.SocketPath(*listenAddress)
	if onSocket && public == "" {
		return errors.New("--listen unix:... needs --public-host: only tailscale serve can reach a socket")
	}
	if *sidecarURL != "" {
		if err := checkSidecarURL(*sidecarURL); err != nil {
			return err
		}
	}
	if err := checkDataDir(*dataDir); err != nil {
		return err
	}
	assets, err := chooseAssets(*assetsDir, *listenAddress)
	if err != nil {
		return err
	}
	testAssets, err := chooseTestAssets(*testAssetsDir, *listenAddress)
	if err != nil {
		return err
	}
	listen, requireHost := httpx.ListenLoopback, httpx.RequireHost
	address := *listenAddress
	if onSocket {
		listen, requireHost, address = httpx.ListenSocket, httpx.RequireServeHost, socketPath
	}
	listener, err := listen(address)
	if err != nil {
		return err
	}
	defer func() { _ = listener.Close() }()

	database, err := store.Open(ctx, *dataDir, nil)
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()
	// The server has no scheduler: file bodies whose item never arrived are deleted at start and on
	// each upload (spec/api.md, "File bodies").
	if _, err := database.SweepFiles(ctx); err != nil {
		return err
	}
	host := public
	var originAllowed func(*http.Request, string) bool
	if public != "" {
		originAllowed = httpx.PublicOrigin(public)
	} else if host, err = loopbackHost(listener.Addr()); err != nil {
		return err
	}
	sessions := pairing.New(nil)
	hub := events.New()
	handler, err := httpx.New(httpx.Config{
		Assets: assets, Tests: testAssets, Routes: api.Routes(api.Deps{Backend: database, Sessions: sessions, Events: hub, Hub: hub, StoreAuth: database,
			SetupAddress: func(token string) { printSetupAddress(stdout, host, token) },
		}), Auth: sessions.Authenticator(database),
		Logger: slog.New(slog.NewTextHandler(stderr, nil)), OriginAllowed: originAllowed,
	})
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler:           requireHost(public, handler),
		ReadHeaderTimeout: 5 * time.Second,
		// Large uploads (PUT /v1/snapshot, PUT /v1/inbox/{id}/file) override this for themselves
		// with http.ResponseController.SetReadDeadline.
		ReadTimeout: 15 * time.Second,
		// A streaming response (GET /v1/events, M16) overrides this for itself with
		// http.ResponseController.SetWriteDeadline; do not rely on or raise this value for it.
		WriteTimeout:   30 * time.Second,
		IdleTimeout:    60 * time.Second,
		MaxHeaderBytes: 16 << 10,
	}
	// A stream never ends by itself, and Shutdown waits for handlers: close them first.
	server.RegisterOnShutdown(hub.Close)
	// The watchdog ends serve by cancelling the context the shutdown goroutine waits on.
	ctx, cancelServe := context.WithCancel(ctx)
	defer cancelServe()
	watchdogResult := make(chan error, 1)
	shutdownComplete := make(chan struct{})
	serving := make(chan struct{})
	go func() {
		defer close(shutdownComplete)
		select {
		case <-ctx.Done():
		case <-serving:
			return
		}
		shutdownContext, cancel := context.WithTimeout(context.WithoutCancel(ctx), shutdownGrace)
		defer cancel()
		_ = server.Shutdown(shutdownContext)
	}()
	if *sidecarURL != "" {
		ticker := time.NewTicker(sidecarProbeInterval)
		defer ticker.Stop()
		probeClient := &http.Client{
			Timeout: sidecarProbeTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
		go func() {
			err := watchSidecar(ctx, ticker.C, probeSidecar(probeClient, *sidecarURL),
				sidecarMaxFailures, slog.New(slog.NewTextHandler(stderr, nil)))
			watchdogResult <- err
			if err != nil {
				cancelServe()
			}
		}()
	}
	_, _ = fmt.Fprintf(stdout, "listening on %s\n", listener.Addr())
	if err := announceSetup(ctx, database, host, stdout); err != nil {
		close(serving)
		<-shutdownComplete

		return err
	}
	serveErr := server.Serve(httpx.LimitListener(listener, maxConcurrentConnections))
	close(serving)
	<-shutdownComplete
	select {
	case err := <-watchdogResult:
		if err != nil {
			return err
		}
	default:
	}
	if !errors.Is(serveErr, http.ErrServerClosed) {
		return fmt.Errorf("serve HTTP: %w", serveErr)
	}

	return nil
}

// checkDataDir refuses a missing --data-dir, a path that does not exist and a path that is not a
// directory, each with a message that says which.
func checkDataDir(dir string) error {
	if dir == "" {
		return errors.New("--data-dir is required: give the directory that holds lnweb.db")
	}
	info, err := os.Stat(dir)
	if err != nil {
		return fmt.Errorf("--data-dir: %w (create the directory first)", err)
	}
	if !info.IsDir() {
		return fmt.Errorf("--data-dir %q is not a directory", dir)
	}

	return nil
}

// loopbackHost is the host serve prints and records for reset without --public-host: localhost and
// the actual listen port.
func loopbackHost(listen net.Addr) (string, error) {
	tcp, ok := listen.(*net.TCPAddr)
	if !ok {
		return "", fmt.Errorf("unexpected listen address %v", listen)
	}

	return net.JoinHostPort("localhost", strconv.Itoa(tcp.Port)), nil
}

// printSetupAddress prints the setup address line. It is the only line besides reset's that
// carries a token, and the only one serve prints after start (a wipe prints it too).
func printSetupAddress(stdout io.Writer, host, token string) {
	_, _ = fmt.Fprintf(stdout, "setup address: %s\n", setupAddress(host, token))
}

// announceSetup records the host that reset will print and, on an unclaimed installation, mints a
// fresh setup token and prints the setup address once (P7).
func announceSetup(ctx context.Context, database *store.Store, host string, stdout io.Writer) error {
	token, minted, err := database.StartUp(ctx, host)
	if err != nil {
		return err
	}
	if minted {
		printSetupAddress(stdout, host, token)
	}

	return nil
}

// setupAddress is the address the claim page opens from: https for a public host, http for a
// loopback one.
func setupAddress(host, token string) string {
	scheme := "https"
	if httpx.IsLoopbackHost(host) {
		scheme = "http"
	}

	return scheme + "://" + host + "/#setup=" + token
}
