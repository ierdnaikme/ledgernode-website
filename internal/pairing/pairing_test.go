package pairing

import (
	"errors"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

func TestMemoryStaysBounded(t *testing.T) {
	now := time.Unix(1000, 0)
	manager := New(func() time.Time { return now })
	for range 3 * maxSessions {
		started, err := manager.Start(StartInput{Request: webpair.PairStartRequest{BrowserLabel: "x"}, InstallationID: "i"})
		if err != nil {
			t.Fatal(err)
		}
		if err := manager.Cancel(started.PairingID); err != nil {
			t.Fatal(err)
		}
		if len(manager.sessions) > maxSessions || len(manager.byToken) != len(manager.sessions) {
			t.Fatalf("sessions %d, tokens %d", len(manager.sessions), len(manager.byToken))
		}
	}
	// Everything is purged once retention has passed.
	now = now.Add(ReadableAfterEnd + retention)
	if _, err := manager.Start(StartInput{Request: webpair.PairStartRequest{BrowserLabel: "x"}, InstallationID: "i"}); err != nil {
		t.Fatal(err)
	}
	if len(manager.sessions) != 1 || len(manager.byToken) != 1 {
		t.Fatalf("after the retention: %d sessions, %d tokens", len(manager.sessions), len(manager.byToken))
	}
}

func TestWaitingSessionsCappedPerSource(t *testing.T) {
	now := time.Unix(1000, 0)
	manager := New(func() time.Time { return now })
	req := webpair.PairStartRequest{BrowserLabel: "x"}
	first, err := manager.Start(StartInput{Request: req, InstallationID: "i", SourceKey: "peer-a"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Start(StartInput{Request: req, InstallationID: "i", SourceKey: "peer-a"}); err != nil {
		t.Fatal(err)
	}
	// A third waiting session from the same source is refused, while another source still succeeds.
	if _, err := manager.Start(StartInput{Request: req, InstallationID: "i", SourceKey: "peer-a"}); !errors.Is(err, ErrTooManySessions) {
		t.Fatalf("3rd session from same source: got %v, want ErrTooManySessions", err)
	}
	if _, err := manager.Start(StartInput{Request: req, InstallationID: "i", SourceKey: "peer-b"}); err != nil {
		t.Fatalf("different source blocked: %v", err)
	}
	// Cancelling one frees a slot for peer-a again.
	if err := manager.Cancel(first.PairingID); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Start(StartInput{Request: req, InstallationID: "i", SourceKey: "peer-a"}); err != nil {
		t.Fatalf("after cancel: %v", err)
	}
	// Expiry also frees the slot.
	now = now.Add(Lifetime)
	if _, err := manager.Start(StartInput{Request: req, InstallationID: "i", SourceKey: "peer-a"}); err != nil {
		t.Fatalf("after expiry: %v", err)
	}
}
