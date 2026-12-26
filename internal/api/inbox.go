package api

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

// inboxListTimeout is GET /v1/inbox's own write deadline: a full 256-item inbox encodes to ~3.5 MB
// of JSON and over a relayed tailnet path can exceed the server-wide 30 s WriteTimeout.
const inboxListTimeout = 2 * time.Minute

func inboxRoutes(backend Backend) []httpx.Route {
	const phone, browser = httpx.KindPhone, httpx.KindBrowser

	return []httpx.Route{
		{
			Pattern: "POST /v1/inbox", Class: httpx.ClassInbox, Auth: browser, Body: httpx.BodyOctet,
			MaxBody: httpx.MaxInboxBody, Handler: postItem(backend),
		},
		// The literal mine wins over {id} for GET; DELETE /v1/inbox/mine is 405 (httpx resolve).
		{Pattern: "GET /v1/inbox/mine", Class: httpx.ClassDefault, Auth: browser, Handler: listMine(backend)},
		{
			Pattern: "DELETE /v1/inbox/{id}", Class: httpx.ClassInbox, ID: httpx.IDItem, Auth: browser,
			Handler: withdrawItem(backend),
		},
		{Pattern: "GET /v1/inbox", Class: httpx.ClassDefault, Auth: phone, Handler: listAll(backend)},
		{
			Pattern: "POST /v1/inbox/{id}/ack", Class: httpx.ClassInbox, ID: httpx.IDItem, Auth: phone,
			Handler: ackItem(backend),
		},
	}
}

// postItem implements POST /v1/inbox. The router has checked the token, the media type and the
// size. This runs the item's steps 1 to 5 against the claimed installation, the phone's inbox key
// and the authenticated browser with the signing key it registered (422 invalid_item with the
// reason), then stores the item (409 item_conflict, 409 inbox_full). The server reads nothing
// inside the ciphertext and logs nothing about the item.
func postItem(backend Backend) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		body, apiErr := httpx.ReadBody(request)
		if apiErr != nil {
			httpx.WriteError(writer, apiErr)

			return
		}
		principal, _ := httpx.PrincipalFrom(request.Context())
		phone, err := backend.Phone(request.Context())
		if err != nil { // ErrNotClaimed: a reset since the token was checked
			httpx.WriteError(writer, httpx.NewError(httpx.CodeUnknownDevice))

			return
		}
		sender, apiErr := registeredBrowser(request, backend, principal.DeviceID)
		if apiErr != nil {
			httpx.WriteError(writer, apiErr)

			return
		}
		header, err := inboxenv.VerifyForStore(body, inboxenv.Pins{
			InstallationID: phone.InstallationID, PhoneInboxPublicKey: phone.InboxKey,
		}, inboxenv.SingleBrowser(sender))
		if err != nil {
			// A reason outside the eight codes of steps 1 to 5 becomes 500 inside InvalidItem.
			httpx.WriteError(writer, httpx.InvalidItem(specenc.CodeOf(err)))

			return
		}
		receivedAt, err := backend.PutItem(request.Context(), store.NewItem{
			ItemID: header.ItemID, BrowserDeviceID: principal.DeviceID, Item: body,
		})
		switch {
		case errors.Is(err, store.ErrItemConflict):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeItemConflict))
		case errors.Is(err, store.ErrInboxFull):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInboxFull))
		case errors.Is(err, store.ErrNotActiveBrowser):
			// Revoked after the token was checked (a revocation in another process). The browser
			// erases itself on device_revoked, as it does on every other route.
			httpx.WriteError(writer, httpx.NewError(httpx.CodeDeviceRevoked))
		case errors.Is(err, store.ErrUnknownBrowser):
			// A reset removed the device row since the token was checked.
			httpx.WriteError(writer, httpx.NewError(httpx.CodeUnknownDevice))
		case err != nil:
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))
		default:
			httpx.WriteJSON(writer, http.StatusOK, []byte(`{"item_id":"`+header.ItemID+
				`","received_at_ms":`+strconv.FormatInt(receivedAt, 10)+`}`))
		}
	}
}

// registeredBrowser finds the authenticated browser's device ID and registered signing key. A
// browser the store no longer lists was removed by a reset since the token was checked
// (unknown_device); a revoked one answers device_revoked, as the authentication layer does.
func registeredBrowser(request *http.Request, backend Backend, deviceID string) (inboxenv.Browser, *httpx.Error) {
	devices, err := backend.Devices(request.Context())
	if err != nil {
		return inboxenv.Browser{}, httpx.NewError(httpx.CodeInternal)
	}
	for _, device := range devices {
		if device.ID != deviceID {
			continue
		}
		if device.RevokedMS != nil {
			return inboxenv.Browser{}, httpx.NewError(httpx.CodeDeviceRevoked)
		}

		return inboxenv.Browser{DeviceID: device.ID, SigningPublicKey: device.SigningKey}, nil
	}

	return inboxenv.Browser{}, httpx.NewError(httpx.CodeUnknownDevice)
}

// listMine answers this browser's waiting items, oldest first, without their bytes.
func listMine(backend Backend) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		principal, _ := httpx.PrincipalFrom(request.Context())
		items, err := backend.ItemsFor(request.Context(), principal.DeviceID)
		if err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		body := []byte(`{"items":[`)
		for index, item := range items {
			if index > 0 {
				body = append(body, ',')
			}
			body = append(body, `{"item_id":"`+item.ItemID+`","received_at_ms":`+strconv.FormatInt(item.ReceivedAtMS, 10)+`}`...)
		}
		httpx.WriteJSON(writer, http.StatusOK, append(body, `]}`...))
	}
}

// listAll answers every waiting item for the phone, oldest first, each with its bytes as unpadded
// base64url. Members are in the order api.md lists them. The answer is at most about 3.5 MB.
func listAll(backend Backend) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		items, err := backend.AllItems(request.Context())
		if err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		body := []byte(`{"items":[`)
		for index, item := range items {
			if index > 0 {
				body = append(body, ',')
			}
			body = append(body, `{"item":"`+specenc.EncodeB64(item.Item)+`","item_id":"`+item.ItemID+
				`","received_at_ms":`+strconv.FormatInt(item.ReceivedAtMS, 10)+`}`...)
		}
		_ = http.NewResponseController(writer).SetWriteDeadline(time.Now().Add(inboxListTimeout))
		httpx.WriteJSON(writer, http.StatusOK, append(body, `]}`...))
	}
}

// withdrawItem deletes the caller's own waiting item. Another browser's item, an item that was
// acknowledged and an unknown item are all 404.
func withdrawItem(backend Backend) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		principal, _ := httpx.PrincipalFrom(request.Context())
		err := backend.DeleteOwnItem(request.Context(), principal.DeviceID, request.PathValue("id"))
		switch {
		case errors.Is(err, store.ErrNoItem):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeNotFound))
		case err != nil:
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))
		default:
			writer.WriteHeader(http.StatusNoContent)
		}
	}
}

// ackItem deletes a waiting item and answers 204, also for a well-formed ID that is not stored.
func ackItem(backend Backend) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		if err := backend.AckItem(request.Context(), request.PathValue("id")); err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		writer.WriteHeader(http.StatusNoContent)
	}
}
