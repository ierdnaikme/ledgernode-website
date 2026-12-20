package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

const (
	sidecarProbeInterval = 10 * time.Second
	sidecarProbeTimeout  = 3 * time.Second
	sidecarMaxFailures   = 3
)

// errSidecarGone is what serve returns when the sidecar watchdog gave up. The process exits
// non-zero, and `restart: unless-stopped` starts it again inside the sidecar's current network
// namespace.
var errSidecarGone = errors.New("the Tailscale sidecar stopped answering")

// checkSidecarURL accepts only a plain http URL on a loopback host: the sidecar shares lnweb's
// network namespace, so anything else is a mistake.
func checkSidecarURL(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" {
		return errors.New("--sidecar-health-url must be an http URL")
	}
	if !httpx.IsLoopbackHost(parsed.Host) {
		return errors.New("--sidecar-health-url must name a loopback host")
	}

	return nil
}

// probeSidecar reports whether something answers at the URL. Any HTTP answer counts: tailscaled
// answers 503 while the tailnet is unreachable, and restarting lnweb would not help then. Only a
// failed connection means the sidecar's namespace is gone.
func probeSidecar(client *http.Client, endpoint string) func(context.Context) error {
	return func(ctx context.Context) error {
		probeContext, cancel := context.WithTimeout(ctx, sidecarProbeTimeout)
		defer cancel()
		request, err := http.NewRequestWithContext(probeContext, http.MethodGet, endpoint, nil)
		if err != nil {
			return err
		}
		response, err := client.Do(request)
		if err != nil {
			return err
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maximumHealthBody))
		_ = response.Body.Close()

		return nil
	}
}

// watchSidecar calls probe on every tick. After maxFailures failures in a row it logs one line and
// returns errSidecarGone; a success resets the count. It returns nil when ctx ends. The log line
// carries no URL and no error text.
func watchSidecar(ctx context.Context, ticks <-chan time.Time, probe func(context.Context) error, maxFailures int, logger *slog.Logger) error {
	failures := 0
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticks:
		}
		if err := probe(ctx); err != nil {
			if ctx.Err() != nil {
				return nil
			}
			failures++
			if failures >= maxFailures {
				logger.Error("sidecar health endpoint unreachable; exiting so the restart policy rejoins the sidecar's network",
					"consecutive_failures", failures)

				return fmt.Errorf("%w: %d probes in a row failed", errSidecarGone, failures)
			}

			continue
		}
		failures = 0
	}
}
