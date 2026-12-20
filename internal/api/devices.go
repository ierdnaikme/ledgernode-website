package api

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

func deviceRoutes(deps Deps) []httpx.Route {
	const phone, browser = httpx.KindPhone, httpx.KindBrowser

	return []httpx.Route{
		{Pattern: "GET /v1/devices", Class: httpx.ClassDefault, Auth: phone, Handler: listDevices(deps.Backend)},
		{
			Pattern: "DELETE /v1/devices/{id}", Class: httpx.ClassDefault, ID: httpx.IDDevice, Auth: phone,
			Handler: revoke(deps, func(request *http.Request) string { return request.PathValue("id") }),
		},
		// The literal self wins over {id} in ServeMux; a test covers it. Active browsers only: a
		// pending token gets 403 (decided item 20), as does the phone.
		{
			Pattern: "DELETE /v1/devices/self", Class: httpx.ClassDefault, Auth: browser,
			Handler: revoke(deps, func(request *http.Request) string {
				principal, _ := httpx.PrincipalFrom(request.Context())

				return principal.DeviceID
			}),
		},
		{Pattern: "POST /v1/wipe", Class: httpx.ClassDefault, Auth: phone, Handler: wipe(deps)},
	}
}

// listDevices answers a JSON array of browsers, active and revoked, in creation order, without the
// phone. Members are in the order api.md lists them.
func listDevices(backend Backend) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		devices, err := backend.Devices(request.Context())
		if err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		body := []byte{'['}
		for index, device := range devices {
			if index > 0 {
				body = append(body, ',')
			}
			body = append(body, `{"device_id":`+specenc.JSONString(device.ID)+
				`,"label":`+specenc.JSONString(device.Label)+
				`,"recipient_public_key":"`+specenc.EncodeB64(device.RecipientKey)+
				`","signing_public_key":"`+specenc.EncodeB64(device.SigningKey)+
				`","created_at_ms":`+strconv.FormatInt(device.CreatedMS, 10)+
				`,"last_seen_at_ms":`+nullable(device.LastSeenMS)+
				`,"revoked_at_ms":`+nullable(device.RevokedMS)+`}`...)
		}
		httpx.WriteJSON(writer, http.StatusOK, append(body, ']'))
	}
}

func nullable(value *int64) string {
	if value == nil {
		return "null"
	}

	return strconv.FormatInt(*value, 10)
}

// revoke revokes a browser and tells its streams. An unknown ID is 404, the phone's ID is 403, and
// revoking a revoked browser is 204 (decided item 13).
func revoke(deps Deps, target func(*http.Request) string) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		id := target(request)
		err := deps.Backend.RevokeBrowser(request.Context(), id)
		switch {
		case errors.Is(err, store.ErrNoDevice):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeNotFound))
		case errors.Is(err, store.ErrIsPhone):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeForbidden))
		case err != nil:
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))
		default:
			if deps.Hub != nil {
				deps.Hub.DeviceRevoked(id)
			}
			writer.WriteHeader(http.StatusNoContent)
		}
	}
}

// wipe deletes every device and snapshot and makes the installation unclaimed with a new setup
// token, as `lnweb reset` does (one store transaction). It then forgets the pairing sessions, which
// belong to the dead installation, tells every stream, and hands the new token to the setup-address
// printer (P8). The caller's own token is gone afterwards, by design. The order matters: the store
// goes first, so a pairing that completes concurrently fails its installation re-check.
func wipe(deps Deps) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		_, token, err := deps.Backend.Reset(request.Context())
		if err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		if deps.Sessions != nil {
			deps.Sessions.Clear()
		}
		if deps.Hub != nil {
			deps.Hub.InstallationWiped()
		}
		if deps.SetupAddress != nil {
			deps.SetupAddress(token)
		}
		writer.WriteHeader(http.StatusNoContent)
	}
}
