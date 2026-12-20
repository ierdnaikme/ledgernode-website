package main

import (
	"bufio"
	"crypto/sha256"
	"database/sql"
	"net/http"
	"path/filepath"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

// A graceful shutdown must not wait for event streams, which never end by themselves.
func TestShutdownClosesOpenEventStreams(t *testing.T) {
	dir := t.TempDir()
	address, stop := startServeIn(t, dir, "--listen", "127.0.0.1:0")

	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, store.FileName)+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	raw := make([]byte, 32)
	raw[0] = 1
	hash := sha256.Sum256(raw)
	for _, query := range []string{
		`UPDATE installation SET state = 'claimed', installation_id = 'abc', claimed_at_ms = 1`,
	} {
		if _, err := db.ExecContext(t.Context(), query); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.ExecContext(t.Context(), `INSERT INTO devices VALUES ('b', 'browser', 'l', x'01', x'02', ?, 1, NULL, NULL)`, hash[:]); err != nil {
		t.Fatal(err)
	}

	var responses []*http.Response
	for range 2 {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+address+"/v1/events", nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Authorization", "Bearer "+specenc.EncodeB64(raw))
		response, err := http.DefaultClient.Do(request) //nolint:bodyclose // closed at the end of the test
		if err != nil || response.StatusCode != http.StatusOK {
			t.Fatalf("stream: %v %v", response, err)
		}
		responses = append(responses, response) //nolint:bodyclose // closed at the end of the test
	}

	finished := make(chan int, 1)
	started := time.Now()
	go func() { finished <- stop() }()
	select {
	case code := <-finished:
		if code != 0 || time.Since(started) > 3*time.Second {
			t.Fatalf("serve exit %d after %v", code, time.Since(started))
		}
	case <-time.After(8 * time.Second):
		t.Fatal("serve did not stop with open event streams")
	}
	for _, response := range responses {
		if _, err := bufio.NewReader(response.Body).ReadString('\n'); err == nil {
			t.Error("a stream delivered data during shutdown")
		}
		_ = response.Body.Close()
	}
}
