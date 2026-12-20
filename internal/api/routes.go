// Package api holds lnweb's API routes. The framework (routing, errors, authentication, limits)
// is internal/httpx; this package supplies the route table and the handlers.
package api

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/events"
	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/pairing"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

// Backend is what the routes need from the store. *store.Store implements it.
type Backend interface {
	Installation(ctx context.Context) (store.Installation, error)
	Claim(ctx context.Context, input store.ClaimInput) (store.ClaimResult, error)
	PairingInfo(ctx context.Context) (store.PairingInfo, error)
	Phone(ctx context.Context) (store.Phone, error)
	AddBrowser(ctx context.Context, browser store.NewBrowser) error
	LatestVersion(ctx context.Context) (int64, error)
	Latest(ctx context.Context) (store.Snapshot, error)
	PutSnapshot(ctx context.Context, input store.PutInput) error
	Devices(ctx context.Context) ([]store.Device, error)
	RevokeBrowser(ctx context.Context, deviceID string) error
	Reset(ctx context.Context) (store.Contents, string, error)
	PutItem(ctx context.Context, item store.NewItem) (int64, error)
	ItemsFor(ctx context.Context, browserDeviceID string) ([]store.ItemInfo, error)
	AllItems(ctx context.Context) ([]store.StoredItem, error)
	DeleteOwnItem(ctx context.Context, browserDeviceID, itemID string) error
	AckItem(ctx context.Context, itemID string) error
	PutFile(ctx context.Context, file store.NewFile) (int64, error)
	File(ctx context.Context, itemID string) ([]byte, error)
}

// Deps is what the routes need.
type Deps struct {
	Backend  Backend
	Sessions *pairing.Manager
	// Events is told about each stored snapshot. Nil means nobody is listening (before M16).
	Events EventHook
	// Hub serves GET /v1/events; nil leaves the route out. StoreAuth is the store's authenticator,
	// which the stream uses to check its token again at each ping. PingInterval is 20 s when zero.
	Hub          *events.Hub
	StoreAuth    httpx.Authenticator
	PingInterval time.Duration
	// SetupAddress prints the setup address for a new setup token after a wipe (P8). serve
	// supplies the same printer it uses at start. Nil prints nothing.
	SetupAddress func(token string)
}

// Routes returns the route table. Later milestones add their routes here.
func Routes(deps Deps) []httpx.Route {
	backend := deps.Backend
	routes := []httpx.Route{
		{Pattern: "GET /v1/status", Class: httpx.ClassDefault, AllowHead: true, Handler: status(backend)},
		{
			Pattern: "POST /v1/claim", Class: httpx.ClassStrict, Body: httpx.BodyJSON, MaxBody: httpx.MaxJSONBody,
			Handler: claim(backend),
		},
	}

	routes = append(routes, deviceRoutes(deps)...)
	routes = append(routes, pairRoutes(backend, deps.Sessions)...)

	routes = append(routes, snapshotRoutes(deps)...)
	routes = append(routes, inboxRoutes(backend)...)
	routes = append(routes, fileRoutes(backend)...)

	return append(routes, eventRoutes(deps)...)
}

func status(backend Backend) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		installation, err := backend.Installation(request.Context())
		if err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		httpx.WriteJSON(writer, http.StatusOK, []byte(`{"state":"`+installation.State+`"}`))
	}
}

// claim implements POST /v1/claim. The order is the payload (400 or 422), then whether the
// installation is claimed (409), then the setup token (401); the last two happen inside the
// store's claim transaction. Nothing from the body is logged.
func claim(backend Backend) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		body, apiErr := httpx.ReadBody(request)
		if apiErr != nil {
			httpx.WriteError(writer, apiErr)

			return
		}
		parsed, err := webpair.ParseClaimRequest(body)
		if err != nil {
			httpx.WriteError(writer, httpx.PayloadError(err))

			return
		}
		signing, okSigning := specenc.DecodeB64(parsed.PhoneSigningPublicKey, 65)
		inbox, okInbox := specenc.DecodeB64(parsed.PhoneInboxPublicKey, 65)
		if !okSigning || !okInbox {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal)) // the parser already checked
			return
		}
		result, err := backend.Claim(request.Context(), store.ClaimInput{
			SetupToken: parsed.SetupToken, SigningKey: signing, InboxKey: inbox,
		})
		switch {
		case errors.Is(err, store.ErrAlreadyClaimed):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeAlreadyClaimed))
		case errors.Is(err, store.ErrBadSetupToken):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeBadSetupToken))
		case err != nil:
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))
		default:
			// Members in canonical (ASCII) order; the values are UUIDs and base64url, so no escaping.
			httpx.WriteJSON(writer, http.StatusOK, []byte(`{"installation_id":"`+result.InstallationID+
				`","phone_device_id":"`+result.PhoneDeviceID+`","token":"`+result.Token+`"}`))
		}
	}
}
