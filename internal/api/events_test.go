package api_test

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

// liveServer serves the rig's handler over a real http.Server whose read and write timeouts are far
// shorter than any stream in the tests, as serve's own are shorter than a stream's life.
func (r *rig) liveServer(t *testing.T) *httptest.Server {
	t.Helper()
	server := httptest.NewUnstartedServer(r.e.handler)
	server.Config.ReadTimeout = 300 * time.Millisecond
	server.Config.WriteTimeout = 300 * time.Millisecond
	server.Config.RegisterOnShutdown(r.e.hub.Close)
	server.Start()
	t.Cleanup(server.Close)

	return server
}

// sse is a client reading one event stream; frames arrive on a channel and the channel closes at EOF.
type sse struct {
	response *http.Response
	frames   chan string
	cancel   context.CancelFunc
}

func openStream(t *testing.T, server *httptest.Server, token string) *sse {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := server.Client().Do(request) //nolint:bodyclose // closed by the cleanup below
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	stream := &sse{response: response, frames: make(chan string, 64), cancel: cancel}
	if response.StatusCode == http.StatusOK {
		go func() {
			defer close(stream.frames)
			reader := bufio.NewReader(response.Body)
			var frame strings.Builder
			for {
				line, err := reader.ReadString('\n')
				if err != nil {
					return
				}
				frame.WriteString(line)
				if line == "\n" {
					stream.frames <- frame.String()
					frame.Reset()
				}
			}
		}()
	}
	t.Cleanup(func() { cancel(); _ = response.Body.Close() })

	return stream
}

// next returns the next frame, "" at EOF, and fails after the timeout.
func (s *sse) next(t *testing.T, timeout time.Duration) string {
	t.Helper()
	select {
	case frame, ok := <-s.frames:
		if !ok {
			return ""
		}

		return frame
	case <-time.After(timeout):
		t.Fatal("no frame within the timeout")

		return ""
	}
}

func (s *sse) expectClosed(t *testing.T) {
	t.Helper()
	if frame := s.next(t, 2*time.Second); frame != "" {
		t.Fatalf("expected the stream to end, got %q", frame)
	}
}

func (s *sse) expectOpen(t *testing.T) {
	t.Helper()
	select {
	case frame, ok := <-s.frames:
		t.Fatalf("expected a quiet open stream, got %q (open %v)", frame, ok)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestEventStreamHeadersAndPublish(t *testing.T) {
	r := newRig(t)
	server := r.liveServer(t)
	stream := openStream(t, server, r.browser.token)
	header := stream.response.Header
	if stream.response.StatusCode != 200 || header.Get("Content-Type") != "text/event-stream" ||
		header.Get("Content-Security-Policy") != httpx.ContentSecurityPolicy || header.Get("Cache-Control") != "no-store" {
		t.Fatalf("status %d headers %v", stream.response.StatusCode, header)
	}
	stream.expectOpen(t) // nothing is sent on connect

	// The stream outlives the server's 300 ms ReadTimeout and WriteTimeout.
	time.Sleep(900 * time.Millisecond)
	started := time.Now()
	if got := r.put(t, r.seal(t, 4, nil), map[string]string{"If-None-Match": "*"}); got.Code != 200 {
		t.Fatalf("PUT = %d %s", got.Code, got.Body)
	}
	if frame := stream.next(t, time.Second); frame != "event: snapshot.published\ndata: {\"version\":4}\n\n" {
		t.Fatalf("frame = %q", frame)
	}
	if time.Since(started) > time.Second {
		t.Fatal("the event took more than a second")
	}
	// And again after a second wait, so a deadline that was set once would have expired.
	time.Sleep(700 * time.Millisecond)
	r.put(t, r.seal(t, 5, nil), map[string]string{"If-Match": `"4"`})
	if frame := stream.next(t, time.Second); !strings.Contains(frame, `{"version":5}`) {
		t.Fatalf("second frame = %q", frame)
	}
}

func TestEventStreamAuthorization(t *testing.T) {
	r := newRig(t)
	server := r.liveServer(t)
	pending := newBrowser(t)
	pending.start(t, r.e)
	for name, test := range map[string]struct {
		token  string
		status int
	}{
		"phone":   {r.phone.token, 403},
		"pending": {pending.token, 403},
		"unknown": {strings.Repeat("A", 43), 401},
		"none":    {"", 401},
	} {
		request, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/v1/events", nil)
		if test.token != "" {
			request.Header.Set("Authorization", "Bearer "+test.token)
		}
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != test.status {
			t.Errorf("%s: %d, want %d", name, response.StatusCode, test.status)
		}
	}
	// HEAD and POST are 405.
	for _, method := range []string{"HEAD", "POST"} {
		request, _ := http.NewRequestWithContext(t.Context(), method, server.URL+"/v1/events", nil)
		request.Header.Set("Authorization", "Bearer "+r.browser.token)
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != 405 {
			t.Errorf("%s = %d", method, response.StatusCode)
		}
	}
}

// pairSecond adds a second active browser.
func pairSecond(t *testing.T, r *rig) *browser {
	t.Helper()
	b := newBrowser(t)
	b.start(t, r.e)
	if got := b.complete(t, r.e, r.phone); got.Code != 204 {
		t.Fatalf("complete = %d", got.Code)
	}

	return b
}

func TestRevokeEndsOnlyThatDevicesStreams(t *testing.T) {
	r := newRig(t)
	second := pairSecond(t, r)
	server := r.liveServer(t)
	first1, first2 := openStream(t, server, r.browser.token), openStream(t, server, r.browser.token)
	other := openStream(t, server, second.token)

	// What M17's route will do: mark the row revoked, then tell the hub.
	if _, err := rawDB(t, r.e).ExecContext(t.Context(), `UPDATE devices SET revoked_at_ms = 5 WHERE device_id = ?`, second.deviceID); err != nil {
		t.Fatal(err)
	}
	r.e.hub.DeviceRevoked(second.deviceID)
	if frame := other.next(t, time.Second); frame != "event: device.revoked\ndata: {}\n\n" {
		t.Fatalf("frame = %q", frame)
	}
	other.expectClosed(t)
	first1.expectOpen(t)
	first2.expectOpen(t)
	r.put(t, r.seal(t, 1, nil), map[string]string{"If-None-Match": "*"})
	for _, stream := range []*sse{first1, first2} {
		if !strings.Contains(stream.next(t, time.Second), "snapshot.published") {
			t.Fatal("the other device lost its stream")
		}
	}
	// The revoked token is refused at connect.
	response, err := server.Client().Do(requestWith(t, server.URL+"/v1/events", second.token))
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != 401 {
		t.Fatalf("revoked token reconnect = %d", response.StatusCode)
	}
}

func requestWith(t *testing.T, url, token string) *http.Request {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+token)

	return request
}

func TestPingAndTheRecheckAgainstTheStore(t *testing.T) {
	r := newRigPing(t, 50*time.Millisecond)
	second := pairSecond(t, r)
	server := r.liveServer(t)
	stream := openStream(t, server, r.browser.token)
	revokedLater := openStream(t, server, second.token)
	if frame := stream.next(t, time.Second); frame != ": ping\n\n" {
		t.Fatalf("first frame = %q", frame)
	}

	// Another process revokes a browser: the stream says so at its next ping and ends.
	if _, err := rawDB(t, r.e).ExecContext(t.Context(), `UPDATE devices SET revoked_at_ms = 5 WHERE device_id = ?`, second.deviceID); err != nil {
		t.Fatal(err)
	}
	for {
		frame := revokedLater.next(t, time.Second)
		if frame == ": ping\n\n" { // a ping may already have been sent
			continue
		}
		if frame != "event: device.revoked\ndata: {}\n\n" {
			t.Fatalf("frame = %q", frame)
		}

		break
	}
	revokedLater.expectClosed(t)

	// `lnweb reset` from another process: a second store handle on the same file is a separate
	// connection, as a second process would be.
	other, err := store.OpenExisting(t.Context(), r.e.dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Close() }()
	if _, _, err := other.Reset(t.Context()); err != nil {
		t.Fatal(err)
	}
	for {
		frame := stream.next(t, time.Second)
		if frame == ": ping\n\n" {
			continue
		}
		if frame != "event: installation.wiped\ndata: {}\n\n" {
			t.Fatalf("frame = %q", frame)
		}

		break
	}
	stream.expectClosed(t)
}

func TestFifthStreamClosesTheOldest(t *testing.T) {
	r := newRig(t)
	server := r.liveServer(t)
	var streams []*sse
	for range 5 {
		streams = append(streams, openStream(t, server, r.browser.token))
	}
	streams[0].expectClosed(t)
	for _, stream := range streams[1:] {
		stream.expectOpen(t)
	}
	r.put(t, r.seal(t, 1, nil), map[string]string{"If-None-Match": "*"})
	for _, stream := range streams[1:] {
		if !strings.Contains(stream.next(t, time.Second), "snapshot.published") {
			t.Fatal("a newer stream missed the event")
		}
	}
	if r.e.hub.Count() != 4 {
		t.Fatalf("streams = %d", r.e.hub.Count())
	}
}

func TestWipeThroughTheHubEndsEveryStream(t *testing.T) {
	r := newRig(t)
	second := pairSecond(t, r)
	server := r.liveServer(t)
	streams := []*sse{openStream(t, server, r.browser.token), openStream(t, server, second.token)}
	r.e.hub.InstallationWiped()
	for _, stream := range streams {
		if frame := stream.next(t, time.Second); frame != "event: installation.wiped\ndata: {}\n\n" {
			t.Fatalf("frame = %q", frame)
		}
		stream.expectClosed(t)
	}
}

func TestGracefulShutdownClosesEveryStream(t *testing.T) {
	r := newRig(t)
	server := r.liveServer(t)
	streams := []*sse{openStream(t, server, r.browser.token), openStream(t, server, r.browser.token)}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	started := time.Now()
	if err := server.Config.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v (streams were not closed)", err)
	}
	if time.Since(started) > time.Second {
		t.Fatalf("Shutdown took %v", time.Since(started))
	}
	for _, stream := range streams {
		stream.expectClosed(t)
	}
}

func TestStreamsLeaveNothingBehind(t *testing.T) {
	r := newRig(t)
	server := r.liveServer(t)
	settle := func() int {
		time.Sleep(50 * time.Millisecond)
		runtime.GC()

		return runtime.NumGoroutine()
	}
	before := settle()
	var streams []*sse
	for range 12 {
		streams = append(streams, openStream(t, server, r.browser.token))
	}
	if r.e.hub.Count() != 4 {
		t.Fatalf("streams = %d, want 4 (the rest were evicted)", r.e.hub.Count())
	}
	for _, stream := range streams {
		stream.cancel()
		_ = stream.response.Body.Close()
	}
	deadline := time.Now().Add(3 * time.Second)
	for r.e.hub.Count() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if r.e.hub.Count() != 0 {
		t.Fatalf("hub still holds %d streams after the clients left", r.e.hub.Count())
	}
	server.CloseClientConnections()
	var after int
	for range 40 {
		if after = settle(); after <= before+2 {
			return
		}
	}
	t.Fatalf("goroutines: %d before, %d after", before, after)
}

func TestStreamLogsOnlyTheRequestLineWhenItEnds(t *testing.T) {
	r := newRig(t)
	server := r.liveServer(t)
	stream := openStream(t, server, r.browser.token)
	r.put(t, r.seal(t, 1, nil), map[string]string{"If-None-Match": "*"})
	stream.next(t, time.Second)
	if strings.Contains(r.e.logs.String(), "GET /v1/events") {
		t.Fatal("the stream was logged before it ended")
	}
	r.e.hub.InstallationWiped()
	stream.next(t, time.Second)
	stream.expectClosed(t)
	deadline := time.Now().Add(time.Second)
	for !strings.Contains(r.e.logs.String(), `route="GET /v1/events" status=200`) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	logs := r.e.logs.String()
	if strings.Count(logs, "/v1/events") != 1 || strings.Contains(logs, "snapshot.published") || !strings.Contains(logs, "duration_ms=") {
		t.Fatalf("logs:\n%s", logs)
	}
}
