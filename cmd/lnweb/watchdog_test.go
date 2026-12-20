package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// runFake feeds one tick per scripted probe result and returns watchSidecar's result.
func runFake(t *testing.T, results []error, maxFailures int) (int, string, error) {
	t.Helper()
	ticks := make(chan time.Time, len(results))
	for range results {
		ticks <- time.Time{}
	}
	calls := 0
	var logs bytes.Buffer
	probe := func(context.Context) error {
		result := results[calls]
		calls++

		return result
	}
	done := make(chan error, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		done <- watchSidecar(ctx, ticks, probe, maxFailures, slog.New(slog.NewTextHandler(&logs, nil)))
	}()
	select {
	case err := <-done:
		return calls, logs.String(), err
	case <-time.After(2 * time.Second):
		cancel()
		return calls, logs.String(), <-done // every scripted tick was consumed without giving up
	}
}

func TestWatchSidecarGivesUpAfterConsecutiveFailures(t *testing.T) {
	t.Parallel()
	down := errors.New("connection refused to http://127.0.0.1:9002/healthz")
	calls, logs, err := runFake(t, []error{down, down, down, nil}, 3)
	if !errors.Is(err, errSidecarGone) || calls != 3 {
		t.Fatalf("got %v after %d probes, want errSidecarGone after 3", err, calls)
	}
	if strings.Count(logs, "\n") != 1 || strings.Contains(logs, "9002") || strings.Contains(logs, "refused") {
		t.Fatalf("want exactly one line without the URL or error text, got %q", logs)
	}
}

func TestWatchSidecarSuccessResetsTheCount(t *testing.T) {
	t.Parallel()
	down := errors.New("down")
	calls, _, err := runFake(t, []error{down, down, nil, down, down, nil}, 3)
	if err != nil || calls != 6 {
		t.Fatalf("got %v after %d probes, want nil after 6", err, calls)
	}
}

func TestWatchSidecarStopsOnCancel(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- watchSidecar(ctx, make(chan time.Time), func(context.Context) error { return errors.New("down") }, 1, slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)))
	}()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("got %v, want nil", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("watchdog did not stop on cancel")
	}
}

func TestProbeSidecarCountsAnyHTTPAnswerAsAlive(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	address := server.URL
	if err := probeSidecar(server.Client(), address)(context.Background()); err != nil {
		t.Fatalf("a 503 answer must count as alive: %v", err)
	}
	server.Close()
	if err := probeSidecar(http.DefaultClient, address)(context.Background()); err == nil {
		t.Fatal("a refused connection must count as a failure")
	}
}

func TestCheckSidecarURL(t *testing.T) {
	t.Parallel()
	for raw, ok := range map[string]bool{
		"http://127.0.0.1:9002/healthz": true, "http://localhost:9002/healthz": true,
		"https://127.0.0.1:9002/": false, "http://example.com/healthz": false, "nonsense": false,
	} {
		if err := checkSidecarURL(raw); (err == nil) != ok {
			t.Errorf("%q: got %v, want ok=%v", raw, err, ok)
		}
	}
}
