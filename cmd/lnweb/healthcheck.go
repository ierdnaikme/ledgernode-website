package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

const (
	defaultHealthURL     = "http://127.0.0.1:8080/healthz"
	defaultSocket        = "/run/lnweb/lnweb.sock"
	defaultHealthTimeout = 5 * time.Second
	maximumHealthBody    = 1 << 10
)

// runHealthcheck requests /healthz on the loopback server and fails unless it answers healthy. The
// image runs it without --url, whichever way its server listens: it then asks the socket of the
// deployment, if there is one, and the loopback port when nothing answers there.
func runHealthcheck(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("healthcheck", flag.ContinueOnError)
	flags.SetOutput(stderr)
	endpoint := flags.String("url", "", "lnweb health endpoint: a loopback HTTP URL, or unix:/path (default: the socket "+defaultSocket+" if it exists, then "+defaultHealthURL+")")
	timeout := flags.Duration("timeout", defaultHealthTimeout, "probe timeout")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("healthcheck accepts no positional arguments")
	}
	probeContext, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	endpoints := []string{*endpoint}
	if *endpoint == "" {
		endpoints = defaultEndpoints(defaultSocket)
	}
	var failures []error
	for _, candidate := range endpoints {
		err := probeHealth(probeContext, candidate)
		if err == nil {
			_, _ = fmt.Fprintln(stdout, "status: ok")

			return nil
		}
		failures = append(failures, err)
	}

	return errors.Join(failures...)
}

// defaultEndpoints leaves the socket out when it does not exist, so that a server on the loopback
// port fails with that port's error alone.
func defaultEndpoints(socket string) []string {
	if _, err := os.Stat(socket); err != nil {
		return []string{defaultHealthURL}
	}

	return []string{httpx.SocketScheme + socket, defaultHealthURL}
}

func probeHealth(ctx context.Context, endpoint string) error {
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	if socket, ok := httpx.SocketPath(endpoint); ok {
		endpoint = "http://localhost/healthz"
		client.Transport = &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var dialer net.Dialer

				return dialer.DialContext(ctx, "unix", socket)
			},
		}
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return errors.New("health endpoint must be an HTTP URL or unix:/path")
	}
	if !httpx.IsLoopbackHost(parsed.Host) {
		return errors.New("health endpoint must name a loopback host")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return fmt.Errorf("build health request: %w", err)
	}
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

	return nil
}
