package phonesim_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"testing/fstest"

	"github.com/ierdnaikme/ledgernode-website/internal/api"
	"github.com/ierdnaikme/ledgernode-website/internal/events"
	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/pairing"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

// server is the real handler as serve builds it, over a temporary data directory.
type server struct {
	*httptest.Server
	store *store.Store
	setup string
}

func newServer(t *testing.T) *server {
	t.Helper()
	database, err := store.Open(t.Context(), t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	sessions := pairing.New(nil)
	hub := events.New()
	handler, err := httpx.New(httpx.Config{
		Assets: fstest.MapFS{}, Auth: sessions.Authenticator(database),
		Routes: api.Routes(api.Deps{Backend: database, Sessions: sessions, Events: hub, Hub: hub, StoreAuth: database}),
	})
	if err != nil {
		t.Fatal(err)
	}
	live := httptest.NewServer(httpx.RequireLoopbackHost(handler))
	t.Cleanup(live.Close)

	return &server{Server: live, store: database}
}

// claimQR is the claim QR text the browser would draw.
func (s *server) claimQR(t *testing.T) string {
	t.Helper()
	if s.setup == "" {
		token, minted, err := s.store.StartUp(t.Context(), "localhost:1")
		if err != nil || !minted {
			t.Fatal(minted, err)
		}
		s.setup = token
	}

	return string(webpair.ClaimQR{Origin: s.URL, SetupToken: s.setup}.Encode())
}

// browser acts as an enrolled browser: it has one of the vector recipient keys, starts a pairing,
// draws the QR with its own secret, and verifies the MAC.
type browser struct {
	label     string
	recipient *ecdh.PrivateKey
	signing   string
	secret    string
	deviceID  string
	pairingID string
	token     string
	server    *server
}

func newBrowser(t *testing.T, s *server, vectorName string) *browser {
	t.Helper()
	recipient, err := ecdh.P256().NewPrivateKey(phonesim.VectorScalar("browser " + vectorName + " recipient"))
	if err != nil {
		t.Fatal(err)
	}
	signing, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)

	return &browser{
		label: "Safari on Mac", recipient: recipient, signing: specenc.EncodeB64(signing.PublicKey().Bytes()),
		secret: specenc.EncodeB64(secret), server: s,
	}
}

func (b *browser) call(t *testing.T, method, path, body, token string) (int, []byte) {
	t.Helper()
	var reader *bytes.Reader
	if body != "" {
		reader = bytes.NewReader([]byte(body))
	} else {
		reader = bytes.NewReader(nil)
	}
	request, err := http.NewRequestWithContext(t.Context(), method, b.server.URL+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	var data bytes.Buffer
	_, _ = data.ReadFrom(response.Body)

	return response.StatusCode, data.Bytes()
}

// start returns the pairing QR text.
func (b *browser) start(t *testing.T) string {
	t.Helper()
	start := webpair.PairStartRequest{
		BrowserLabel: b.label, BrowserRecipientPublicKey: specenc.EncodeB64(b.recipient.PublicKey().Bytes()),
		BrowserSigningPublicKey: b.signing,
	}
	status, data := b.call(t, "POST", "/v1/pair/start", string(start.Encode()), "")
	if status != 200 {
		t.Fatalf("start = %d %s", status, data)
	}
	var answer struct {
		DeviceID  string `json:"browser_device_id"`
		PairingID string `json:"pairing_id"`
		Token     string `json:"token"`
	}
	if err := json.Unmarshal(data, &answer); err != nil {
		t.Fatal(err)
	}
	b.deviceID, b.pairingID, b.token = answer.DeviceID, answer.PairingID, answer.Token

	return string(b.qr().Encode())
}

func (b *browser) qr() webpair.PairingQR {
	return webpair.PairingQR{
		BrowserDeviceID: b.deviceID, BrowserLabel: b.label, BrowserRecipientPublicKey: specenc.EncodeB64(b.recipient.PublicKey().Bytes()),
		BrowserSigningPublicKey: b.signing, Origin: b.server.URL, PairingID: b.pairingID, PairingSecret: b.secret,
	}
}

// verify reads the status and checks the MAC as the browser does.
func (b *browser) verify(t *testing.T) error {
	t.Helper()
	status, data := b.call(t, "GET", "/v1/pair/"+b.pairingID+"/status", "", b.token)
	if status != 200 {
		t.Fatalf("status = %d %s", status, data)
	}
	answer, err := webpair.ParseStatusAnswer(data)
	if err != nil || answer.State != webpair.StateCompleted {
		t.Fatalf("status answer %+v, %v", answer, err)
	}

	return webpair.VerifyMAC(b.qr(), answer.Phone, answer.ConfirmationMAC)
}

func (b *browser) open(t *testing.T, phone *phonesim.Phone, envelope []byte) (*mirrorschema.Opened, error) {
	t.Helper()
	signing, _ := specenc.DecodeB64(phone.SigningPublicKey(), 65)

	return mirrorschema.OpenEnvelope(envelope,
		mirrorenv.Pins{InstallationID: phone.State().InstallationID, PhoneSigningPublicKey: signing},
		mirrorenv.Self{DeviceID: b.deviceID, RecipientKey: b.recipient}, mirrorenv.State{}, mirrorschema.SupportedMinor)
}

func readVector(t *testing.T, name string) (content []byte, counts map[string]int) {
	t.Helper()
	data, err := os.ReadFile("../../spec/vectors/" + name) //nolint:gosec // fixed test paths
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Content   json.RawMessage `json:"content"`
		RowCounts map[string]int  `json:"row_counts"`
	}
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatal(err)
	}

	return file.Content, file.RowCounts
}

func TestFullFlow(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	phone, err := phonesim.New()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := phone.Publish(ctx, []byte("{}"), 1); !errors.Is(err, phonesim.ErrNotClaimed) {
		t.Fatalf("Publish before Claim: %v", err)
	}
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	state := phone.State()
	if state.Origin != s.URL || state.Token == "" || !specenc.ValidUUID(state.InstallationID) || !specenc.ValidUUID(state.PhoneDeviceID) {
		t.Fatalf("state after claim: %+v", state)
	}
	// A second claim fails with the API code.
	var apiErr *phonesim.APIError
	if err := phone.Claim(ctx, s.claimQR(t)); !errors.As(err, &apiErr) || apiErr.Code != "already_claimed" {
		t.Fatalf("second claim: %v", err)
	}

	// No browser yet: nothing is published.
	if _, _, err := phone.Publish(ctx, []byte("{}"), 1); !errors.Is(err, phonesim.ErrNoRecipients) {
		t.Fatalf("Publish with no browser: %v", err)
	}

	browserA, browserB := newBrowser(t, s, "A"), newBrowser(t, s, "B")
	for _, b := range []*browser{browserA, browserB} {
		if err := phone.CompletePairing(ctx, b.start(t)); err != nil {
			t.Fatal(err)
		}
		if err := b.verify(t); err != nil {
			t.Fatalf("the browser rejects the phone's MAC: %v", err)
		}
	}
	devices, err := phone.Devices(ctx)
	if err != nil || len(devices) != 2 || devices[0].DeviceID != browserA.deviceID {
		t.Fatalf("devices = %+v, %v", devices, err)
	}

	content, counts := readVector(t, "mirror-1.1.json")
	version, envelope, err := phone.Publish(ctx, content, 1)
	if err != nil || version != 1 {
		t.Fatalf("Publish = %d, %v", version, err)
	}
	for _, b := range []*browser{browserA, browserB} {
		opened, err := b.open(t, phone, envelope)
		if err != nil {
			t.Fatalf("browser %s cannot open: %v", b.deviceID, err)
		}
		for table, want := range counts {
			if got := len(opened.Mirror.Tables[table]); got != want {
				t.Errorf("table %s: %d rows, want %d", table, got, want)
			}
		}
	}

	// Revoking B drops it from the next envelope's recipients.
	if err := phone.Revoke(ctx, browserB.deviceID); err != nil {
		t.Fatal(err)
	}
	version, envelope, err = phone.Publish(ctx, content, 1)
	if err != nil || version != 2 {
		t.Fatalf("second Publish = %d, %v", version, err)
	}
	if _, err := browserA.open(t, phone, envelope); err != nil {
		t.Fatalf("A cannot open v2: %v", err)
	}
	if _, err := browserB.open(t, phone, envelope); specenc.CodeOf(err) != mirrorenv.CodeRecipientMissing {
		t.Fatalf("revoked B opened v2 or failed otherwise: %v", err)
	}
	header, err := mirrorenv.VerifyForStore(envelope, mirrorenv.Pins{InstallationID: state.InstallationID, PhoneSigningPublicKey: mustKey(t, phone)})
	if err != nil || len(header.Recipients) != 1 {
		t.Fatalf("recipients = %v, %v", header, err)
	}

	// A stale phone (same keys and token, an old last version) adopts current_version on 412.
	stale, err := phonesim.FromState(func() phonesim.State { s := phone.State(); s.LastVersion = 0; return s }())
	if err != nil {
		t.Fatal(err)
	}
	version, _, err = stale.Publish(ctx, content, 1)
	if err != nil || version != 3 {
		t.Fatalf("stale Publish = %d, %v", version, err)
	}
	// RawPut: replaying an older envelope or a wrong precondition is a typed 412.
	_, err = phone.RawPut(ctx, envelope, phonesim.Precondition{IfMatch: 3})
	if !errors.As(err, &apiErr) || apiErr.Status != 412 || apiErr.CurrentVersion != 3 {
		t.Fatalf("replay: %v", err)
	}
	if _, err := phone.RawPut(ctx, []byte("junk"), phonesim.Precondition{IfMatch: 3}); !errors.As(err, &apiErr) || apiErr.Reason != "envelope.malformed" {
		t.Fatalf("junk: %v", err)
	}

	// With every browser revoked there is nobody to publish to.
	if err := phone.Revoke(ctx, browserA.deviceID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := phone.Publish(ctx, content, 1); !errors.Is(err, phonesim.ErrNoRecipients) {
		t.Fatalf("Publish with all browsers revoked: %v", err)
	}

	// Wipe: the phone forgets its claim and the server is unclaimed.
	if err := phone.Wipe(ctx); err != nil {
		t.Fatal(err)
	}
	if phone.State().Token != "" || phone.State().InstallationID != "" {
		t.Fatalf("state after wipe: %+v", phone.State())
	}
	if info, err := s.store.Installation(ctx); err != nil || info.State != store.StateUnclaimed {
		t.Fatalf("installation after wipe: %+v, %v", info, err)
	}
	if _, err := phone.Devices(ctx); !errors.Is(err, phonesim.ErrNotClaimed) {
		t.Fatalf("Devices after wipe: %v", err)
	}
}

func mustKey(t *testing.T, phone *phonesim.Phone) []byte {
	t.Helper()
	key, ok := specenc.DecodeB64(phone.SigningPublicKey(), 65)
	if !ok {
		t.Fatal("key")
	}

	return key
}

func TestWrongSecretIsRejectedByTheBrowser(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	phone, _ := phonesim.New()
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	b := newBrowser(t, s, "A")
	if err := phone.CompletePairing(ctx, b.start(t), phonesim.WithWrongSecret()); err != nil {
		t.Fatalf("the server cannot see the MAC and must accept it: %v", err)
	}
	if err := b.verify(t); specenc.CodeOf(err) != webpair.CodeMACMismatch {
		t.Fatalf("verify = %v, want %s", err, webpair.CodeMACMismatch)
	}
	// The right secret verifies.
	good := newBrowser(t, s, "B")
	if err := phone.CompletePairing(ctx, good.start(t)); err != nil {
		t.Fatal(err)
	}
	if err := good.verify(t); err != nil {
		t.Fatal(err)
	}
}

func TestPairingOriginMustBeThePinned(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	phone, _ := phonesim.New()
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	b := newBrowser(t, s, "A")
	b.start(t)
	qr := b.qr()
	qr.Origin = "http://localhost:1"
	if err := phone.CompletePairing(ctx, string(qr.Encode())); specenc.CodeOf(err) != webpair.CodeOriginMismatch {
		t.Fatalf("err = %v", err)
	}
	if err := phone.CompletePairing(ctx, "not a QR"); specenc.CodeOf(err) != webpair.CodeMalformed {
		t.Fatalf("err = %v", err)
	}
}

func TestVectorKeysAndStateRoundTrip(t *testing.T) {
	phone, err := phonesim.New(phonesim.WithVectorKeys())
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile("../../spec/vectors/keys.json")
	if err != nil {
		t.Fatal(err)
	}
	var keys struct {
		Phone struct {
			Inbox struct {
				PublicKey string `json:"public_key"`
			} `json:"inbox"`
			Signing struct {
				PublicKey string `json:"public_key"`
			} `json:"signing"`
		} `json:"phone"`
	}
	if err := json.Unmarshal(data, &keys); err != nil {
		t.Fatal(err)
	}
	if phone.SigningPublicKey() != keys.Phone.Signing.PublicKey || phone.InboxPublicKey() != keys.Phone.Inbox.PublicKey {
		t.Fatal("WithVectorKeys does not give the vector phone keys")
	}
	again, err := phonesim.FromState(phone.State())
	if err != nil || again.SigningPublicKey() != phone.SigningPublicKey() {
		t.Fatalf("state round trip: %v", err)
	}
	// Fresh phones differ.
	one, _ := phonesim.New()
	two, _ := phonesim.New()
	if one.SigningPublicKey() == two.SigningPublicKey() {
		t.Fatal("two fresh phones share a key")
	}
}
