// Package api holds lnweb's API routes. The framework (routing, errors, authentication, limits)
// is internal/httpx; this package supplies the route table and the handlers.
package api

import (
	"context"
	"errors"
	"net/http"
	"sync"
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

// The limits on simultaneous large transfers (snapshots and file bodies, up to 16 MiB each), which
// bound the memory they hold. A transfer can stall for minutes on a slow path, so no device may be
// able to hold up another: one device has at most maxTransfersPerDevice, which leaves the other
// browsers half of maxBrowserTransfers, and the phone never waits for the browsers.
const (
	maxTransfersPerDevice = 3
	maxBrowserTransfers   = 6
)

// largeTransferWait is how long a large transfer waits for a slot before answering 429 rate_limited.
const largeTransferWait = 5 * time.Second

// transferSlots hands out the slots. byDevice keeps one small entry for each device that has made a
// large transfer since the server started.
type transferSlots struct {
	browsers chan struct{}
	mutex    sync.Mutex
	byDevice map[string]chan struct{}
}

func newTransferSlots() *transferSlots {
	return &transferSlots{browsers: make(chan struct{}, maxBrowserTransfers), byDevice: map[string]chan struct{}{}}
}

func (s *transferSlots) device(id string) chan struct{} {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	slots, ok := s.byDevice[id]
	if !ok {
		slots = make(chan struct{}, maxTransfersPerDevice)
		s.byDevice[id] = slots
	}

	return slots
}

// begin takes a slot for the request's device, waiting up to largeTransferWait. Without one it
// answers 429 rate_limited and returns false. The caller must call release when the transfer ends.
func (s *transferSlots) begin(writer http.ResponseWriter, request *http.Request) (release func(), ok bool) {
	principal, _ := httpx.PrincipalFrom(request.Context())
	needed := []chan struct{}{s.device(principal.DeviceID)}
	if principal.Kind != httpx.KindPhone {
		needed = append(needed, s.browsers)
	}
	held := 0
	release = func() {
		for _, slots := range needed[:held] {
			<-slots
		}
	}
	timer := time.NewTimer(largeTransferWait)
	defer timer.Stop()
	for _, slots := range needed {
		select {
		case slots <- struct{}{}:
			held++
		case <-request.Context().Done():
			release()

			return nil, false
		case <-timer.C:
			release()
			writer.Header().Set("Retry-After", "5")
			httpx.WriteError(writer, httpx.NewError(httpx.CodeRateLimited))

			return nil, false
		}
	}

	return release, true
}

// Routes returns the route table. Later milestones add their routes here.
func Routes(deps Deps) []httpx.Route {
	backend := deps.Backend
	transfers := newTransferSlots()
	routes := []httpx.Route{
		{Pattern: "GET /v1/status", Class: httpx.ClassDefault, AllowHead: true, Handler: status(backend)},
		{
			Pattern: "POST /v1/claim", Class: httpx.ClassStrict, Body: httpx.BodyJSON, MaxBody: httpx.MaxJSONBody,
			Handler: claim(backend),
		},
	}

	routes = append(routes, deviceRoutes(deps)...)
	routes = append(routes, pairRoutes(backend, deps.Sessions)...)

	routes = append(routes, snapshotRoutes(deps, transfers)...)
	routes = append(routes, inboxRoutes(backend)...)
	routes = append(routes, fileRoutes(backend, transfers)...)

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
