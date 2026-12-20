// Command prfprobe serves the WebAuthn PRF probe page on loopback. It contains no ledger code.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/probes/prf"
)

const (
	defaultListenAddress = "127.0.0.1:8090"
	shutdownGrace        = 5 * time.Second

	// probePolicy is the probe's own CSP. It has no wasm allowance because the probe has no wasm.
	probePolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
		"connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
)

const usage = `Usage:
  prfprobe serve [--listen ADDRESS]

serve listens on loopback only (127.0.0.1, ::1 or localhost). Default 127.0.0.1:8090.
`

func newHandler() http.Handler {
	return httpx.NewHandlerWithPolicy(prf.Files(), probePolicy)
}

func run(ctx context.Context, arguments []string, stdout, stderr io.Writer) int {
	if len(arguments) == 0 || arguments[0] != "serve" {
		_, _ = io.WriteString(stderr, usage)

		return 2
	}
	if err := runServe(ctx, arguments[1:], stdout, stderr); err != nil {
		_, _ = fmt.Fprintf(stderr, "prfprobe: %v\n", err)

		return 1
	}

	return 0
}

func runServe(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	flags.SetOutput(stderr)
	listenAddress := flags.String("listen", defaultListenAddress, "loopback HTTP listen address")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("serve accepts no positional arguments")
	}
	listener, err := httpx.ListenLoopback(*listenAddress)
	if err != nil {
		return err
	}
	defer func() { _ = listener.Close() }()

	server := &http.Server{
		Handler:           newHandler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
	serving := make(chan struct{})
	shutdownComplete := make(chan struct{})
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
	_, _ = fmt.Fprintf(stdout, "listening on %s\n", listener.Addr())
	serveErr := server.Serve(listener)
	close(serving)
	<-shutdownComplete
	if !errors.Is(serveErr, http.ErrServerClosed) {
		return fmt.Errorf("serve HTTP: %w", serveErr)
	}

	return nil
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	code := run(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}
