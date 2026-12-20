package api

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/pairing"
	"github.com/ierdnaikme/ledgernode-website/internal/ratelimit"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

func pairRoutes(backend Backend, sessions *pairing.Manager) []httpx.Route {
	const phone, browser, pending = httpx.KindPhone, httpx.KindBrowser, httpx.KindPending
	return []httpx.Route{
		{
			Pattern: "POST /v1/pair/start", Class: httpx.ClassStrict, Body: httpx.BodyJSON, MaxBody: httpx.MaxJSONBody,
			Handler: pairStart(backend, sessions),
		},
		{
			Pattern: "GET /v1/pair/{id}/status", Class: httpx.ClassDefault, ID: httpx.IDPairing,
			Auth: browser | pending, Handler: pairStatus(sessions),
		},
		{
			Pattern: "POST /v1/pair/{id}/complete", Class: httpx.ClassDefault, ID: httpx.IDPairing, Auth: phone,
			Body: httpx.BodyJSON, MaxBody: httpx.MaxJSONBody, Handler: pairComplete(backend, sessions),
		},
		{
			Pattern: "DELETE /v1/pair/{id}", Class: httpx.ClassDefault, ID: httpx.IDPairing,
			Auth: phone | browser | pending, Handler: pairCancel(sessions),
		},
	}
}

func fail(writer http.ResponseWriter, code string) { httpx.WriteError(writer, httpx.NewError(code)) }

func pairStart(backend Backend, sessions *pairing.Manager) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		body, apiErr := httpx.ReadBody(request)
		if apiErr != nil {
			httpx.WriteError(writer, apiErr)

			return
		}
		parsed, err := webpair.ParsePairStartRequest(body)
		if err != nil {
			httpx.WriteError(writer, httpx.PayloadError(err))

			return
		}
		info, err := backend.PairingInfo(request.Context())
		switch {
		case err != nil:
			fail(writer, httpx.CodeInternal)

			return
		case !info.Claimed:
			fail(writer, httpx.CodeNotClaimed)

			return
		}
		started, err := sessions.Start(pairing.StartInput{
			Request: *parsed, InstallationID: info.InstallationID, ActiveBrowsers: info.ActiveBrowsers,
			SourceKey: ratelimit.SourceKey(request),
		})
		switch {
		case errors.Is(err, pairing.ErrTooManyDevices):
			fail(writer, httpx.CodeTooManyDevices)
		case errors.Is(err, pairing.ErrTooManySessions):
			fail(writer, httpx.CodeRateLimited)
		case err != nil:
			fail(writer, httpx.CodeInternal)
		default:
			// Canonical member order; the values are UUID, integer and base64url text.
			httpx.WriteJSON(writer, http.StatusOK, []byte(`{"browser_device_id":"`+started.BrowserDeviceID+
				`","expires_at_ms":`+strconv.FormatInt(started.ExpiresAtMS, 10)+
				`,"pairing_id":"`+started.PairingID+`","token":"`+started.Token+`"}`))
		}
	}
}

// ownsSession reports whether the caller is this session's browser: its pending token, or after
// completion its active browser token.
func ownsSession(principal httpx.Principal, view pairing.View) bool {
	switch principal.Kind {
	case httpx.KindPending:
		return principal.PairingID == view.ID
	case httpx.KindBrowser:
		return view.State == webpair.StateCompleted && principal.DeviceID == view.BrowserDeviceID
	default:
		return false
	}
}

func pairStatus(sessions *pairing.Manager) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		principal, _ := httpx.PrincipalFrom(request.Context())
		view, ok := sessions.View(request.PathValue("id"))
		switch {
		case !ok:
			fail(writer, httpx.CodePairingExpired)
		case !ownsSession(principal, view):
			fail(writer, httpx.CodeForbidden)
		default:
			httpx.WriteJSON(writer, http.StatusOK, webpair.StatusAnswer{
				State: view.State, ConfirmationMAC: view.ConfirmationMAC, Phone: view.Phone,
			}.Encode())
		}
	}
}

func pairComplete(backend Backend, sessions *pairing.Manager) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		body, apiErr := httpx.ReadBody(request)
		if apiErr != nil {
			httpx.WriteError(writer, apiErr)

			return
		}
		parsed, err := webpair.ParseCompleteRequest(body)
		if err != nil {
			httpx.WriteError(writer, httpx.PayloadError(err))

			return
		}
		err = sessions.Complete(request.Context(), request.PathValue("id"), *parsed, backend)
		switch {
		case errors.Is(err, pairing.ErrExpired):
			fail(writer, httpx.CodePairingExpired)
		case errors.Is(err, pairing.ErrState):
			fail(writer, httpx.CodePairingState)
		case errors.Is(err, pairing.ErrPhoneMismatch):
			fail(writer, httpx.CodeInvalidPayload)
		case errors.Is(err, pairing.ErrTooManyDevices):
			fail(writer, httpx.CodeTooManyDevices)
		case err != nil:
			fail(writer, httpx.CodeInternal)
		default:
			writer.WriteHeader(http.StatusNoContent)
		}
	}
}

func pairCancel(sessions *pairing.Manager) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		principal, _ := httpx.PrincipalFrom(request.Context())
		id := request.PathValue("id")
		view, ok := sessions.View(id)
		switch {
		case !ok:
			fail(writer, httpx.CodePairingExpired)

			return
		case principal.Kind != httpx.KindPhone && !ownsSession(principal, view):
			fail(writer, httpx.CodeForbidden)

			return
		}
		switch err := sessions.Cancel(id); {
		case errors.Is(err, pairing.ErrExpired):
			fail(writer, httpx.CodePairingExpired)
		case err != nil:
			fail(writer, httpx.CodeInternal)
		default:
			writer.WriteHeader(http.StatusNoContent)
		}
	}
}
