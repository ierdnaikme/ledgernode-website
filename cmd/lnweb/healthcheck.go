package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

const (
	defaultHealthURL     = "http://127.0.0.1:8080/healthz"
	defaultHealthTimeout = 5 * time.Second
	maximumHealthBody    = 1 << 10
)

// runHealthcheck requests /healthz on the loopback server and fails unless it answers healthy.
func runHealthcheck(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("healthcheck", flag.ContinueOnError)
	flags.SetOutput(stderr)
	endpoint := flags.String("url", defaultHealthURL, "lnweb health endpoint")
	timeout := flags.Duration("timeout", defaultHealthTimeout, "probe timeout")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("healthcheck accepts no positional arguments")
	}
	if !strings.HasPrefix(*endpoint, "http://") && !strings.HasPrefix(*endpoint, "https://") {
		return errors.New("health endpoint must be an HTTP URL")
	}
	probeContext, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(probeContext, http.MethodGet, *endpoint, nil)
	if err != nil {
		return fmt.Errorf("build health request: %w", err)
	}
	client := &http.Client{Timeout: *timeout}
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("probe health endpoint: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(response.Body, maximumHealthBody))
	if err != nil {
		return fmt.Errorf("read health response: %w", err)
	}
	if response.StatusCode != http.StatusOK || string(body) != httpx.HealthBody {
		return fmt.Errorf("lnweb is not serving: HTTP %d", response.StatusCode)
	}
	_, _ = fmt.Fprintln(stdout, "status: ok")

	return nil
}
