package api

import (
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/events"
	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

const (
	// PingInterval is the spec's 20 seconds between ": ping" comments.
	PingInterval = 20 * time.Second
	// streamWriteTimeout bounds one write. It is the stream's own deadline, set with
	// http.ResponseController before every write; the server-wide WriteTimeout must never cut a
	// stream, and a client that stops reading must not hold a handler forever.
	streamWriteTimeout = 10 * time.Second
)

func eventRoutes(deps Deps) []httpx.Route {
	if deps.Hub == nil {
		return nil
	}

	return []httpx.Route{{
		Pattern: "GET /v1/events", Class: httpx.ClassDefault, Auth: httpx.KindBrowser, Handler: stream(deps),
	}}
}

// stream serves GET /v1/events. The response headers go out at once, and the first event is
// whatever happens next: the server sends nothing on connect (decided item 16).
//
// Every PingInterval it sends a ": ping" comment and authenticates the token again with the
// store's authenticator (deps.StoreAuth, not the pairing composite, which would answer for a
// pending token). A revoked token gets device.revoked and the stream ends. A token the store no
// longer knows can only mean the rows were deleted by a wipe or a reset, possibly in another
// process, so the stream gets installation.wiped: the browser then erases at once, where a silent
// close would look like a network error and cost a reconnect, a 401 and a second round trip. A
// lookup failure that is neither is transient and does not end the stream.
func stream(deps Deps) http.HandlerFunc {
	interval := deps.PingInterval
	if interval <= 0 {
		interval = PingInterval
	}

	return func(writer http.ResponseWriter, request *http.Request) {
		principal, _ := httpx.PrincipalFrom(request.Context())
		hash, _ := httpx.TokenSHA256(request)
		subscription, err := deps.Hub.Subscribe(principal.DeviceID)
		if err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		defer deps.Hub.Unsubscribe(subscription)

		// Re-check device status after subscribing to close the race where revocation or wipe
		// finished between request authentication and Hub.Subscribe.
		if deps.StoreAuth != nil {
			if _, err := deps.StoreAuth.Authenticate(request.Context(), hash); err != nil {
				switch {
				case errors.Is(err, httpx.ErrDeviceRevoked):
					httpx.WriteError(writer, httpx.NewError(httpx.CodeDeviceRevoked))
				case errors.Is(err, httpx.ErrUnknownToken):
					httpx.WriteError(writer, httpx.NewError(httpx.CodeUnknownDevice))
				default:
					httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))
				}

				return
			}
		}

		controller := http.NewResponseController(writer)
		// A server-wide ReadTimeout and WriteTimeout would end a long stream; clear the read side
		// and set the write side before every write.
		_ = controller.SetReadDeadline(time.Time{})
		write := func(text string) bool {
			if err := controller.SetWriteDeadline(time.Now().Add(streamWriteTimeout)); err != nil {
				return false
			}
			if _, err := io.WriteString(writer, text); err != nil {
				return false
			}

			return controller.Flush() == nil
		}
		writer.Header().Set("Content-Type", "text/event-stream")
		if err := controller.SetWriteDeadline(time.Now().Add(streamWriteTimeout)); err != nil {
			return
		}
		writer.WriteHeader(http.StatusOK)
		if controller.Flush() != nil {
			return
		}

		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case message := <-subscription.Events():
				if !write(message.Frame()) || message.Final {
					return
				}
			case <-subscription.Done():
				return
			case <-request.Context().Done():
				return
			case <-ticker.C:
				_, err := deps.StoreAuth.Authenticate(request.Context(), hash)
				switch {
				case errors.Is(err, httpx.ErrDeviceRevoked):
					write(events.Message{Name: events.NameDeviceRevoked, Data: "{}"}.Frame())

					return
				case errors.Is(err, httpx.ErrUnknownToken):
					write(events.Message{Name: events.NameInstallationWiped, Data: "{}"}.Frame())

					return
				}
				if !write(": ping\n\n") {
					return
				}
			}
		}
	}
}
