// Package events is the server-sent-events hub (spec/api.md, section 5). It knows streams and
// messages, not HTTP: internal/api owns the handler.
package events

import (
	"errors"
	"strconv"
	"sync"
)

// The limits.
const (
	// MaxStreamsPerDevice is how many streams one device may hold; a fifth closes the oldest.
	MaxStreamsPerDevice = 4
	// bufferSize is the room a stream has for events its client has not read yet. A stream whose
	// buffer is full is dropped, not waited for: the hub never blocks on a slow client. The
	// browser reconnects and fetches the snapshot with If-None-Match, so a drop loses nothing.
	bufferSize = 8
)

// ErrClosed is returned by Subscribe after Close.
var ErrClosed = errors.New("events: hub closed")

// Message is one event. Final means the stream ends after it.
type Message struct {
	Name  string
	Data  string
	Final bool
}

// The three events of the spec.
const (
	NameSnapshotPublished = "snapshot.published"
	NameDeviceRevoked     = "device.revoked"
	NameInstallationWiped = "installation.wiped"
)

// Frame is the wire text of a message: "event:" and "data:" lines and a blank line, with \n line
// endings and no id or retry field.
func (m Message) Frame() string { return "event: " + m.Name + "\ndata: " + m.Data + "\n\n" }

// Stream is one subscriber.
type Stream struct {
	deviceID string
	events   chan Message
	done     chan struct{}
	once     sync.Once
}

// DeviceID returns the device the stream belongs to.
func (s *Stream) DeviceID() string { return s.deviceID }

// Events delivers messages. After a Final message the hub sends nothing more.
func (s *Stream) Events() <-chan Message { return s.events }

// Done is closed when the hub ends the stream without a final message: it was the oldest of five,
// it fell behind, or the hub closed.
func (s *Stream) Done() <-chan struct{} { return s.done }

func (s *Stream) end() { s.once.Do(func() { close(s.done) }) }

// Hub fans events out to streams. All methods are safe for concurrent use.
type Hub struct {
	mutex    sync.Mutex
	closed   bool
	byDevice map[string][]*Stream // oldest first
}

// New returns an empty hub.
func New() *Hub { return &Hub{byDevice: map[string][]*Stream{}} }

// Subscribe opens a stream for a device. When the device already holds MaxStreamsPerDevice, the
// oldest is ended first.
func (h *Hub) Subscribe(deviceID string) (*Stream, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if h.closed {
		return nil, ErrClosed
	}
	stream := &Stream{deviceID: deviceID, events: make(chan Message, bufferSize), done: make(chan struct{})}
	streams := h.byDevice[deviceID]
	for len(streams) >= MaxStreamsPerDevice {
		streams[0].end()
		streams = streams[1:]
	}
	h.byDevice[deviceID] = append(streams, stream)

	return stream, nil
}

// Unsubscribe removes a stream. It is safe to call twice and after the hub dropped the stream.
func (h *Hub) Unsubscribe(stream *Stream) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.remove(stream)
}

func (h *Hub) remove(stream *Stream) {
	streams := h.byDevice[stream.deviceID]
	for index, candidate := range streams {
		if candidate == stream {
			streams = append(streams[:index:index], streams[index+1:]...)

			break
		}
	}
	if len(streams) == 0 {
		delete(h.byDevice, stream.deviceID)
	} else {
		h.byDevice[stream.deviceID] = streams
	}
}

// deliver hands a message to a stream without blocking. A full buffer drops the stream. The caller
// holds the mutex.
func (h *Hub) deliver(stream *Stream, message Message) {
	select {
	case stream.events <- message:
		if message.Final {
			h.remove(stream)
		}
	default:
		h.remove(stream)
		stream.end()
	}
}

// SnapshotPublished sends snapshot.published to every stream. It implements api.EventHook.
func (h *Hub) SnapshotPublished(version int64) {
	message := Message{Name: NameSnapshotPublished, Data: `{"version":` + strconv.FormatInt(version, 10) + `}`}
	h.mutex.Lock()
	defer h.mutex.Unlock()
	for _, streams := range h.byDevice {
		for _, stream := range append([]*Stream(nil), streams...) {
			h.deliver(stream, message)
		}
	}
}

// DeviceRevoked sends device.revoked to that device's streams, which then end.
func (h *Hub) DeviceRevoked(deviceID string) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	for _, stream := range append([]*Stream(nil), h.byDevice[deviceID]...) {
		h.deliver(stream, Message{Name: NameDeviceRevoked, Data: "{}", Final: true})
	}
}

// InstallationWiped sends installation.wiped to every stream, which then end.
func (h *Hub) InstallationWiped() {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	for _, streams := range h.byDevice {
		for _, stream := range append([]*Stream(nil), streams...) {
			h.deliver(stream, Message{Name: NameInstallationWiped, Data: "{}", Final: true})
		}
	}
}

// Close ends every stream and refuses new ones. serve calls it on shutdown, because
// http.Server.Shutdown waits for handlers and a stream never ends by itself.
func (h *Hub) Close() {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.closed = true
	for device, streams := range h.byDevice {
		for _, stream := range streams {
			stream.end()
		}
		delete(h.byDevice, device)
	}
}

// Count returns the number of open streams (for tests).
func (h *Hub) Count() int {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	total := 0
	for _, streams := range h.byDevice {
		total += len(streams)
	}

	return total
}
