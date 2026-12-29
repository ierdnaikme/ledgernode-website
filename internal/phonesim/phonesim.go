// Package phonesim is a Go stand-in for the iPhone app, for tests and development. It claims an
// installation, completes pairings, publishes sealed snapshots, revokes browsers and wipes, over the
// real HTTP API. Its keys are test keys. It is never linked into lnweb: a test and a CI step check
// that `go list -deps ./cmd/lnweb` names neither this package nor internal/cmd/phonesim.
package phonesim

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

// maxResponse bounds what the simulator reads back from a server.
const maxResponse = 64 << 20

// ErrNoRecipients is returned by Publish when no browser is active: an envelope needs 1 to 16
// recipients, so nothing is published.
var ErrNoRecipients = errors.New("phonesim: no active browser to publish to")

// ErrNotClaimed is returned by calls that need a claim, before Claim and after Wipe.
var ErrNotClaimed = errors.New("phonesim: the phone has not claimed an installation")

// APIError is a non-success answer of the server.
type APIError struct {
	Status         int
	Code           string // the "error" member
	Reason         string // invalid_envelope: the envelope validation code
	CurrentVersion int64  // version_conflict
}

func (e *APIError) Error() string {
	text := fmt.Sprintf("phonesim: server answered %d %s", e.Status, e.Code)
	if e.Reason != "" {
		text += " (" + e.Reason + ")"
	}
	if e.Code == "version_conflict" {
		text += " (current version " + strconv.FormatInt(e.CurrentVersion, 10) + ")"
	}

	return text
}

// State is everything the simulator needs to be itself again later: the pins, the token, the
// private keys (hex scalars) and the last version it published. It is test data only.
type State struct {
	Origin         string `json:"origin"`
	InstallationID string `json:"installation_id"`
	PhoneDeviceID  string `json:"phone_device_id"`
	Token          string `json:"token"`
	SigningScalar  string `json:"signing_private_scalar_hex"`
	InboxScalar    string `json:"inbox_private_scalar_hex"`
	LastVersion    int64  `json:"last_version"`
	// Decisions are the results the phone has recorded for inbox items (web_inbox_items on the real
	// phone). They are replayed into every later snapshot until they leave the 90-day window.
	Decisions []Decision `json:"decisions,omitempty"`
	// Withdrawn holds the items the browsers took back, from the lists the phone has read.
	Withdrawn proposal.Withdrawals `json:"withdrawn,omitempty"`
}

// Device is a browser as GET /v1/devices lists it.
type Device struct {
	DeviceID           string `json:"device_id"`
	Label              string `json:"label"`
	RecipientPublicKey string `json:"recipient_public_key"`
	SigningPublicKey   string `json:"signing_public_key"`
	CreatedAtMS        int64  `json:"created_at_ms"`
	LastSeenAtMS       *int64 `json:"last_seen_at_ms"`
	RevokedAtMS        *int64 `json:"revoked_at_ms"`
}

type config struct {
	client     *http.Client
	now        func() time.Time
	vectorKeys bool
	phase2     bool
}

// Option configures New and FromState.
type Option func(*config)

// WithVectorKeys makes New use the phone keys of spec/vectors/keys.json ("phone signing" and "phone
// inbox") instead of fresh random ones.
func WithVectorKeys() Option { return func(c *config) { c.vectorKeys = true } }

// WithHTTPClient replaces the default client (a 30 second timeout).
func WithHTTPClient(client *http.Client) Option { return func(c *config) { c.client = client } }

// WithClock replaces the clock that stamps created_at_ms in sealed envelopes.
func WithClock(now func() time.Time) Option { return func(c *config) { c.now = now } }

// VectorScalar derives a vector test key's private scalar the way spec/vectors/keys.json does:
// SHA-256("ln-web vectors|" + label).
func VectorScalar(label string) []byte {
	sum := sha256.Sum256([]byte("ln-web vectors|" + label))

	return sum[:]
}

// Phone is the simulator.
type Phone struct {
	config  config
	state   State
	signing *ecdsa.PrivateKey
	inbox   *ecdh.PrivateKey
}

func newConfig(options []Option) config {
	c := config{client: &http.Client{Timeout: 30 * time.Second}, now: time.Now}
	for _, option := range options {
		option(&c)
	}

	return c
}

// New returns a phone with fresh random keys, or the vector keys with WithVectorKeys.
func New(options ...Option) (*Phone, error) {
	c := newConfig(options)
	state := State{}
	if c.vectorKeys {
		state.SigningScalar = hex.EncodeToString(VectorScalar("phone signing"))
		state.InboxScalar = hex.EncodeToString(VectorScalar("phone inbox"))
	} else {
		signing, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, fmt.Errorf("phonesim: generate signing key: %w", err)
		}
		inbox, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			return nil, fmt.Errorf("phonesim: generate inbox key: %w", err)
		}
		signingScalar, err := signing.Bytes()
		if err != nil {
			return nil, fmt.Errorf("phonesim: signing key: %w", err)
		}
		state.SigningScalar = hex.EncodeToString(signingScalar)
		state.InboxScalar = hex.EncodeToString(inbox.Bytes())
	}

	return FromState(state, options...)
}

// FromState rebuilds a phone from a saved state.
func FromState(state State, options ...Option) (*Phone, error) {
	c := newConfig(options)
	signingScalar, err := hex.DecodeString(state.SigningScalar)
	if err != nil {
		return nil, fmt.Errorf("phonesim: signing key: %w", err)
	}
	signing, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), signingScalar)
	if err != nil {
		return nil, fmt.Errorf("phonesim: signing key: %w", err)
	}
	inboxScalar, err := hex.DecodeString(state.InboxScalar)
	if err != nil {
		return nil, fmt.Errorf("phonesim: inbox key: %w", err)
	}
	inbox, err := ecdh.P256().NewPrivateKey(inboxScalar)
	if err != nil {
		return nil, fmt.Errorf("phonesim: inbox key: %w", err)
	}

	return &Phone{config: c, state: state, signing: signing, inbox: inbox}, nil
}

// State returns a copy of the state, to save.
func (p *Phone) State() State { return p.state }

// SigningPublicKey returns the phone's signing public key as canonical base64url.
func (p *Phone) SigningPublicKey() string { return specenc.EncodeB64(p.signingPublic()) }

// InboxPublicKey returns the phone's inbox public key as canonical base64url.
func (p *Phone) InboxPublicKey() string { return specenc.EncodeB64(p.inbox.PublicKey().Bytes()) }

func (p *Phone) signingPublic() []byte {
	public, _ := p.signing.PublicKey.Bytes()

	return public
}

// request sends one request. The phone sends no Origin header, so none is set here.
func (p *Phone) request(ctx context.Context, method, path string, body []byte, headers map[string]string, authenticated bool) (int, []byte, error) {
	if p.state.Origin == "" {
		return 0, nil, ErrNotClaimed
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	request, err := http.NewRequestWithContext(ctx, method, p.state.Origin+path, reader)
	if err != nil {
		return 0, nil, fmt.Errorf("phonesim: %w", err)
	}
	if authenticated {
		if p.state.Token == "" {
			return 0, nil, ErrNotClaimed
		}
		request.Header.Set("Authorization", "Bearer "+p.state.Token)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response, err := p.config.client.Do(request)
	if err != nil {
		return 0, nil, fmt.Errorf("phonesim: %s %s: %w", method, path, err)
	}
	defer func() { _ = response.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(response.Body, maxResponse))
	if err != nil {
		return 0, nil, fmt.Errorf("phonesim: read %s %s: %w", method, path, err)
	}

	return response.StatusCode, data, nil
}

// check turns a non-success answer into an *APIError.
func check(status int, data []byte, want ...int) error {
	for _, ok := range want {
		if status == ok {
			return nil
		}
	}
	var body struct {
		Error          string `json:"error"`
		Reason         string `json:"reason"`
		CurrentVersion int64  `json:"current_version"`
	}
	_ = json.Unmarshal(data, &body)

	return &APIError{Status: status, Code: body.Error, Reason: body.Reason, CurrentVersion: body.CurrentVersion}
}

var jsonHeaders = map[string]string{"Content-Type": "application/json"}

// Claim claims the installation named by a claim QR text. The test-tool loopback origins are
// accepted. It pins the origin, the installation ID, the phone device ID and the token.
func (p *Phone) Claim(ctx context.Context, claimQR string) error {
	qr, err := webpair.ParseClaimQR([]byte(claimQR), webpair.Options{AllowLoopbackOrigin: true})
	if err != nil {
		return fmt.Errorf("phonesim: claim QR: %w", err)
	}
	body := webpair.ClaimRequest{
		PhoneInboxPublicKey: p.InboxPublicKey(), PhoneSigningPublicKey: p.SigningPublicKey(), SetupToken: qr.SetupToken,
	}.Encode()
	previous := p.state.Origin
	p.state.Origin = qr.Origin
	status, data, err := p.request(ctx, http.MethodPost, "/v1/claim", body, jsonHeaders, false)
	if err == nil {
		err = check(status, data, http.StatusOK)
	}
	if err != nil {
		p.state.Origin = previous

		return err
	}
	var answer struct {
		InstallationID string `json:"installation_id"`
		PhoneDeviceID  string `json:"phone_device_id"`
		Token          string `json:"token"`
	}
	if err := json.Unmarshal(data, &answer); err != nil {
		p.state.Origin = previous

		return fmt.Errorf("phonesim: claim answer: %w", err)
	}
	p.state.InstallationID, p.state.PhoneDeviceID, p.state.Token, p.state.LastVersion =
		answer.InstallationID, answer.PhoneDeviceID, answer.Token, 0

	return nil
}

// PairOption configures CompletePairing.
type PairOption func(*pairConfig)

type pairConfig struct{ wrongSecret bool }

// WithWrongSecret computes the confirmation MAC under a random secret instead of the QR's, so the
// browser's check fails with pair.mac_mismatch. The server cannot tell, and still answers 204.
func WithWrongSecret() PairOption { return func(c *pairConfig) { c.wrongSecret = true } }

// payload is the phone payload of this phone's claim.
func (p *Phone) payload() webpair.PhonePayload {
	return webpair.PhonePayload{
		InstallationID: p.state.InstallationID, PhoneDeviceID: p.state.PhoneDeviceID,
		PhoneInboxPublicKey: p.InboxPublicKey(), PhoneSigningPublicKey: p.SigningPublicKey(),
	}
}

// CompletePairing parses a pairing QR text, checks that its origin is the pinned one
// (pair.origin_mismatch), computes the confirmation MAC and posts the completion.
func (p *Phone) CompletePairing(ctx context.Context, pairingQR string, options ...PairOption) error {
	var config pairConfig
	for _, option := range options {
		option(&config)
	}
	if p.state.Token == "" {
		return ErrNotClaimed
	}
	qr, err := webpair.ParsePairingQR([]byte(pairingQR), webpair.Options{AllowLoopbackOrigin: true})
	if err != nil {
		return fmt.Errorf("phonesim: pairing QR: %w", err)
	}
	if err := webpair.CheckOrigin(*qr, p.state.Origin); err != nil {
		return err
	}
	macInput := *qr
	if config.wrongSecret {
		secret := make([]byte, 32)
		if _, err := rand.Read(secret); err != nil {
			return fmt.Errorf("phonesim: %w", err)
		}
		macInput.PairingSecret = specenc.EncodeB64(secret)
	}
	phone := p.payload()
	mac, ok := webpair.ConfirmationMAC(macInput, phone)
	if !ok {
		return errors.New("phonesim: the pairing secret is not canonical")
	}
	body := webpair.CompleteRequest{ConfirmationMAC: mac, Phone: phone}.Encode()
	status, data, err := p.request(ctx, http.MethodPost, "/v1/pair/"+qr.PairingID+"/complete", body, jsonHeaders, true)
	if err != nil {
		return err
	}

	return check(status, data, http.StatusNoContent)
}

// Devices lists the browsers, revoked ones included.
func (p *Phone) Devices(ctx context.Context) ([]Device, error) {
	status, data, err := p.request(ctx, http.MethodGet, "/v1/devices", nil, nil, true)
	if err != nil {
		return nil, err
	}
	if err := check(status, data, http.StatusOK); err != nil {
		return nil, err
	}
	var devices []Device
	if err := json.Unmarshal(data, &devices); err != nil {
		return nil, fmt.Errorf("phonesim: device list: %w", err)
	}

	return devices, nil
}

// Revoke revokes a browser.
func (p *Phone) Revoke(ctx context.Context, deviceID string) error {
	status, data, err := p.request(ctx, http.MethodDelete, "/v1/devices/"+deviceID, nil, nil, true)
	if err != nil {
		return err
	}

	return check(status, data, http.StatusNoContent)
}

// Wipe wipes the installation. Afterwards the phone's token is gone, so it forgets its claim (but
// keeps its keys and its origin, ready for a new claim).
func (p *Phone) Wipe(ctx context.Context) error {
	status, data, err := p.request(ctx, http.MethodPost, "/v1/wipe", nil, nil, true)
	if err != nil {
		return err
	}
	if err := check(status, data, http.StatusNoContent); err != nil {
		return err
	}
	p.state.InstallationID, p.state.PhoneDeviceID, p.state.Token, p.state.LastVersion = "", "", "", 0

	return nil
}

// Precondition is the If-Match or If-None-Match of a PUT. Exactly one is sent: IfNoneMatch (the
// first write) when set, else If-Match with the quoted IfMatch version.
type Precondition struct {
	IfNoneMatch bool
	IfMatch     int64
}

func (c Precondition) headers() map[string]string {
	headers := map[string]string{"Content-Type": "application/octet-stream"}
	if c.IfNoneMatch {
		headers["If-None-Match"] = "*"
	} else {
		headers["If-Match"] = `"` + strconv.FormatInt(c.IfMatch, 10) + `"`
	}

	return headers
}

// RawPut sends exactly these bytes with the given precondition, for rollback, replay and
// tamper tests. It returns the stored version, or an *APIError.
func (p *Phone) RawPut(ctx context.Context, envelope []byte, precondition Precondition) (int64, error) {
	status, data, err := p.request(ctx, http.MethodPut, "/v1/snapshot", envelope, precondition.headers(), true)
	if err != nil {
		return 0, err
	}
	if err := check(status, data, http.StatusOK); err != nil {
		return 0, err
	}
	var answer struct {
		Version int64 `json:"version"`
	}
	if err := json.Unmarshal(data, &answer); err != nil {
		return 0, fmt.Errorf("phonesim: PUT answer: %w", err)
	}

	return answer.Version, nil
}

// Publish seals the mirror content JSON for the active browsers and stores it as the next version.
// The recipients are the browsers GET /v1/devices lists as not revoked; with none, Publish returns
// ErrNoRecipients and sends nothing. The version is the last one plus one, with If-Match for the
// last version (If-None-Match: * for the first). On 412 it adopts current_version and retries
// once, as the phone will. It returns the version and the envelope bytes.
func (p *Phone) Publish(ctx context.Context, contentJSON []byte, minor int) (int64, []byte, error) {
	recipients, err := p.recipients(ctx)
	if err != nil {
		return 0, nil, err
	}
	for attempt := 0; ; attempt++ {
		version := p.state.LastVersion + 1
		envelope, err := mirrorenv.Seal(mirrorenv.SealInput{
			InstallationID: p.state.InstallationID, Version: version, CreatedAtMs: p.config.now().UnixMilli(),
			Minor: minor, Recipients: recipients, Content: contentJSON,
		}, p.signing)
		if err != nil {
			return 0, nil, fmt.Errorf("phonesim: seal: %w", err)
		}
		stored, err := p.RawPut(ctx, envelope, Precondition{IfNoneMatch: p.state.LastVersion == 0, IfMatch: p.state.LastVersion})
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Code == "version_conflict" && attempt == 0 {
			p.state.LastVersion = apiErr.CurrentVersion

			continue
		}
		if err != nil {
			return 0, nil, err
		}
		p.state.LastVersion = stored

		return stored, envelope, nil
	}
}

func (p *Phone) recipients(ctx context.Context) ([]mirrorenv.BrowserKey, error) {
	devices, err := p.Devices(ctx)
	if err != nil {
		return nil, err
	}
	var recipients []mirrorenv.BrowserKey
	for _, device := range devices {
		if device.RevokedAtMS != nil {
			continue
		}
		key, ok := specenc.DecodeB64(device.RecipientPublicKey, 65)
		if !ok {
			return nil, fmt.Errorf("phonesim: device %s has a malformed recipient key", device.DeviceID)
		}
		recipients = append(recipients, mirrorenv.BrowserKey{DeviceID: device.DeviceID, PublicKey: key})
	}
	if len(recipients) == 0 {
		return nil, ErrNoRecipients
	}

	return recipients, nil
}
