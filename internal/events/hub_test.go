package events_test

import (
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/events"
)

func subscribe(t *testing.T, hub *events.Hub, device string) *events.Stream {
	t.Helper()
	stream, err := hub.Subscribe(device)
	if err != nil {
		t.Fatal(err)
	}

	return stream
}

func next(t *testing.T, stream *events.Stream) events.Message {
	t.Helper()
	select {
	case message := <-stream.Events():
		return message
	case <-time.After(time.Second):
		t.Fatal("no message")

		return events.Message{}
	}
}

func done(stream *events.Stream) bool {
	select {
	case <-stream.Done():
		return true
	default:
		return false
	}
}

func TestFraming(t *testing.T) {
	hub := events.New()
	stream := subscribe(t, hub, "a")
	hub.SnapshotPublished(7)
	if got := next(t, stream).Frame(); got != "event: snapshot.published\ndata: {\"version\":7}\n\n" {
		t.Fatalf("frame = %q", got)
	}
	hub.DeviceRevoked("a")
	if got := next(t, stream); got.Frame() != "event: device.revoked\ndata: {}\n\n" || !got.Final {
		t.Fatalf("revoked = %+v", got)
	}
	if hub.Count() != 0 {
		t.Fatalf("a finished stream is still registered: %d", hub.Count())
	}
}

func TestFanOut(t *testing.T) {
	hub := events.New()
	a1, a2, b := subscribe(t, hub, "a"), subscribe(t, hub, "a"), subscribe(t, hub, "b")
	hub.SnapshotPublished(1)
	for _, stream := range []*events.Stream{a1, a2, b} {
		if next(t, stream).Name != events.NameSnapshotPublished {
			t.Fatal("snapshot.published missed a stream")
		}
	}
	hub.DeviceRevoked("a")
	for _, stream := range []*events.Stream{a1, a2} {
		if got := next(t, stream); got.Name != events.NameDeviceRevoked || !got.Final {
			t.Fatalf("a: %+v", got)
		}
	}
	select {
	case message := <-b.Events():
		t.Fatalf("device b got %+v", message)
	default:
	}
	hub.SnapshotPublished(2)
	if next(t, b).Data != `{"version":2}` {
		t.Fatal("b lost its stream")
	}
	if hub.Count() != 1 {
		t.Fatalf("count = %d", hub.Count())
	}
	hub.InstallationWiped()
	if got := next(t, b); got.Name != events.NameInstallationWiped || !got.Final {
		t.Fatalf("wipe: %+v", got)
	}
	if hub.Count() != 0 {
		t.Fatalf("count after wipe = %d", hub.Count())
	}
}

func TestFifthStreamEndsTheOldest(t *testing.T) {
	hub := events.New()
	var streams []*events.Stream
	for range 5 {
		streams = append(streams, subscribe(t, hub, "a"))
	}
	if !done(streams[0]) {
		t.Fatal("the oldest stream is still open")
	}
	for _, stream := range streams[1:] {
		if done(stream) {
			t.Fatal("a newer stream was closed")
		}
	}
	if hub.Count() != events.MaxStreamsPerDevice {
		t.Fatalf("count = %d", hub.Count())
	}
	other := subscribe(t, hub, "b")
	if done(other) || hub.Count() != 5 {
		t.Fatal("the limit is per device")
	}
}

func TestSlowConsumerIsDroppedWithoutBlocking(t *testing.T) {
	hub := events.New()
	slow, fast := subscribe(t, hub, "slow"), subscribe(t, hub, "fast")
	started := time.Now()
	for version := range 200 {
		hub.SnapshotPublished(int64(version + 1))
		select { // the fast reader keeps up
		case <-fast.Events():
		default:
			t.Fatalf("the fast stream missed version %d", version+1)
		}
	}
	if time.Since(started) > time.Second {
		t.Fatal("publishing blocked")
	}
	if !done(slow) || done(fast) {
		t.Fatalf("slow done = %v, fast done = %v", done(slow), done(fast))
	}
	if hub.Count() != 1 {
		t.Fatalf("count = %d", hub.Count())
	}
}

func TestCloseEndsEverythingAndRefusesMore(t *testing.T) {
	hub := events.New()
	a, b := subscribe(t, hub, "a"), subscribe(t, hub, "b")
	hub.Close()
	if !done(a) || !done(b) || hub.Count() != 0 {
		t.Fatal("Close left streams open")
	}
	if _, err := hub.Subscribe("a"); err == nil {
		t.Fatal("Subscribe after Close succeeded")
	}
	hub.Unsubscribe(a) // harmless
	hub.SnapshotPublished(1)
	hub.Close()
}
