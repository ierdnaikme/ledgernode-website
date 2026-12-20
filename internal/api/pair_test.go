package api_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

const origin = "http://localhost:8080"

// phoneClient is what the test knows after claiming: the phone's token and payload.
type phoneClient struct {
	token   string
	payload webpair.PhonePayload
}

// browser is a pairing browser: its keys, label and the secret that never leaves the test.
type browser struct {
	label     string
	recipient string
	signing   string
	secret    string
	// from the server
	deviceID, pairingID, token string
	expiresAtMS                int64
}

var remoteCounter, fillerCounter int

// freshRemote gives each call its own rate-limit identity, so that tests that start many sessions
// do not meet the strict class.
func freshRemote() string {
	remoteCounter++

	return "127.0." + strconv.Itoa(remoteCounter/250) + "." + strconv.Itoa(1+remoteCounter%250) + ":4000"
}

func claimPhone(t *testing.T, e *env) phoneClient { return claimPhoneKeys(t, e, inboxKey, signingKey) }

func claimPhoneKeys(t *testing.T, e *env, inbox, signing string) phoneClient {
	t.Helper()
	recorder := e.do(t, "POST", "/v1/claim", claimBodyKeys(e.setup, inbox, signing), map[string]string{"X-Remote": freshRemote()})
	if recorder.Code != 200 {
		t.Fatalf("claim = %d %s", recorder.Code, recorder.Body)
	}
	var answer struct {
		InstallationID string `json:"installation_id"`
		PhoneDeviceID  string `json:"phone_device_id"`
		Token          string `json:"token"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}

	return phoneClient{token: answer.Token, payload: webpair.PhonePayload{
		InstallationID: answer.InstallationID, PhoneDeviceID: answer.PhoneDeviceID,
		PhoneInboxPublicKey: inbox, PhoneSigningPublicKey: signing,
	}}
}

func randomKey(t *testing.T) string {
	t.Helper()
	private, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	return specenc.EncodeB64(private.PublicKey().Bytes())
}

func newBrowser(t *testing.T) *browser {
	t.Helper()
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatal(err)
	}

	return &browser{label: "Safari on Mac", recipient: randomKey(t), signing: randomKey(t), secret: specenc.EncodeB64(secret)}
}

func (b *browser) startBody() string {
	return string(webpair.PairStartRequest{
		BrowserLabel: b.label, BrowserRecipientPublicKey: b.recipient, BrowserSigningPublicKey: b.signing,
	}.Encode())
}

// start posts /v1/pair/start and fills the browser's server-side fields on success.
func (b *browser) start(t *testing.T, e *env) *httptest.ResponseRecorder {
	t.Helper()
	recorder := e.do(t, "POST", "/v1/pair/start", b.startBody(), map[string]string{"X-Remote": freshRemote()})
	if recorder.Code == 200 {
		var answer struct {
			BrowserDeviceID string `json:"browser_device_id"`
			ExpiresAtMS     int64  `json:"expires_at_ms"`
			PairingID       string `json:"pairing_id"`
			Token           string `json:"token"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil {
			t.Fatal(err)
		}
		b.deviceID, b.expiresAtMS, b.pairingID, b.token = answer.BrowserDeviceID, answer.ExpiresAtMS, answer.PairingID, answer.Token
	}

	return recorder
}

func (b *browser) qr() webpair.PairingQR {
	return webpair.PairingQR{
		BrowserDeviceID: b.deviceID, BrowserLabel: b.label, BrowserRecipientPublicKey: b.recipient,
		BrowserSigningPublicKey: b.signing, Origin: origin, PairingID: b.pairingID, PairingSecret: b.secret,
	}
}

func bearer(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

func (b *browser) status(t *testing.T, e *env) *httptest.ResponseRecorder {
	t.Helper()

	return e.do(t, "GET", "/v1/pair/"+b.pairingID+"/status", "", bearer(b.token))
}

// complete has the phone compute the MAC from the QR and send it.
func (b *browser) complete(t *testing.T, e *env, phone phoneClient) *httptest.ResponseRecorder {
	t.Helper()
	mac, ok := webpair.ConfirmationMAC(b.qr(), phone.payload)
	if !ok {
		t.Fatal("MAC")
	}
	body := string(webpair.CompleteRequest{ConfirmationMAC: mac, Phone: phone.payload}.Encode())

	return e.do(t, "POST", "/v1/pair/"+b.pairingID+"/complete", body, bearer(phone.token))
}

func claimedEnv(t *testing.T) (*env, phoneClient) {
	t.Helper()
	e := newEnv(t, "")

	return e, claimPhone(t, e)
}

func rawDB(t *testing.T, e *env) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(e.dir, store.FileName)+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })

	return db
}

func browserCount(t *testing.T, e *env) int {
	t.Helper()
	var count int
	if err := rawDB(t, e).QueryRowContext(t.Context(), `SELECT COUNT(*) FROM devices WHERE kind = 'browser'`).Scan(&count); err != nil {
		t.Fatal(err)
	}

	return count
}

func insertBrowsers(t *testing.T, e *env, count int) {
	t.Helper()
	db := rawDB(t, e)
	for range count {
		fillerCounter++
		hash := sha256.Sum256([]byte("filler" + strconv.Itoa(fillerCounter)))
		if _, err := db.ExecContext(t.Context(), `INSERT INTO devices (device_id, kind, label, signing_public_key,
			recipient_public_key, token_sha256, created_at_ms) VALUES (?, 'browser', 'x', x'01', x'02', ?, 1)`,
			"filler-"+strconv.Itoa(fillerCounter), hash[:]); err != nil {
			t.Fatal(err)
		}
	}
}

func assertCode(t *testing.T, recorder *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if recorder.Code != status || recorder.Body.String() != errorBody(code) {
		t.Errorf("got %d %s, want %d %s", recorder.Code, recorder.Body, status, code)
	}
}

func TestFullPairingFlow(t *testing.T) {
	e, phone := claimedEnv(t)
	b := newBrowser(t)
	started := b.start(t, e)
	if started.Code != 200 {
		t.Fatalf("start = %d %s", started.Code, started.Body)
	}
	if !specenc.ValidUUID(b.deviceID) || b.expiresAtMS != e.clock.Now().Add(10*time.Minute).UnixMilli() {
		t.Errorf("start answer: device %q expires %d", b.deviceID, b.expiresAtMS)
	}
	wantPrefix := `{"browser_device_id":"` + b.deviceID + `","expires_at_ms":` + strconv.FormatInt(b.expiresAtMS, 10) + `,"pairing_id":"`
	if !strings.HasPrefix(started.Body.String(), wantPrefix) {
		t.Errorf("member order: %s", started.Body)
	}
	if browserCount(t, e) != 0 {
		t.Fatal("a pending browser reached the database before completion")
	}
	if r := b.status(t, e); r.Code != 200 || r.Body.String() != `{"state":"waiting"}` {
		t.Fatalf("waiting status = %d %s", r.Code, r.Body)
	}

	if r := b.complete(t, e, phone); r.Code != 204 || r.Body.Len() != 0 {
		t.Fatalf("complete = %d %s", r.Code, r.Body)
	}
	if browserCount(t, e) != 1 {
		t.Fatal("no browser row after completion")
	}
	var label string
	var signing, recipient, hash []byte
	var revoked sql.NullInt64
	if err := rawDB(t, e).QueryRowContext(t.Context(), `SELECT label, signing_public_key, recipient_public_key, token_sha256,
		revoked_at_ms FROM devices WHERE device_id = ?`, b.deviceID).Scan(&label, &signing, &recipient, &hash, &revoked); err != nil {
		t.Fatal(err)
	}
	tokenRaw, _ := specenc.DecodeB64(b.token, 32)
	wantHash := sha256.Sum256(tokenRaw)
	wantSigning, _ := specenc.DecodeB64(b.signing, 65)
	wantRecipient, _ := specenc.DecodeB64(b.recipient, 65)
	if label != b.label || !bytes.Equal(signing, wantSigning) || !bytes.Equal(recipient, wantRecipient) ||
		!bytes.Equal(hash, wantHash[:]) || revoked.Valid {
		t.Errorf("browser row: %s", label)
	}

	// The browser reads the status, any number of times, with the same token, and verifies the MAC.
	for range 3 {
		r := b.status(t, e)
		if r.Code != 200 {
			t.Fatalf("completed status = %d %s", r.Code, r.Body)
		}
		answer, err := webpair.ParseStatusAnswer(r.Body.Bytes())
		if err != nil || answer.State != webpair.StateCompleted {
			t.Fatalf("status answer: %+v %v", answer, err)
		}
		if err := webpair.VerifyMAC(b.qr(), answer.Phone, answer.ConfirmationMAC); err != nil {
			t.Fatalf("the browser cannot verify the MAC: %v", err)
		}
		if string(answer.Phone.Encode()) != string(phone.payload.Encode()) {
			t.Error("phone payload is not canonical")
		}
	}
	// The token is now an ordinary browser token: the store knows it, and a phone route says 403.
	assertCode(t, e.do(t, "GET", "/v1/devices", "", bearer(b.token)), 403, "forbidden")

	logs := e.logs.String()
	for _, secret := range []string{b.secret, b.token, b.pairingID, phone.token, b.recipient, b.signing} {
		if strings.Contains(logs, secret) {
			t.Errorf("log holds %q", secret)
		}
	}
}

func TestPairStartRules(t *testing.T) {
	e := newEnv(t, "")
	b := newBrowser(t)
	assertCode(t, b.start(t, e), 409, "not_claimed")
	claimPhone(t, e)
	assertCode(t, e.do(t, "POST", "/v1/pair/start", `{"v":1}`, map[string]string{"X-Remote": freshRemote()}), 400, "bad_request")
	bad := strings.Replace(b.startBody(), "Safari on Mac", "Safari é", 1)
	assertCode(t, e.do(t, "POST", "/v1/pair/start", bad, map[string]string{"X-Remote": freshRemote()}), 422, "invalid_payload")
	if r := b.start(t, e); r.Code != 200 {
		t.Fatalf("start = %d", r.Code)
	}
}

func TestExpiry(t *testing.T) {
	e, phone := claimedEnv(t)

	waiting := newBrowser(t)
	waiting.start(t, e)
	completed := newBrowser(t)
	completed.start(t, e)
	completed.complete(t, e, phone)
	cancelled := newBrowser(t)
	cancelled.start(t, e)
	e.do(t, "DELETE", "/v1/pair/"+cancelled.pairingID, "", bearer(phone.token))

	e.clock.Advance(10*time.Minute - time.Second)
	if r := waiting.status(t, e); r.Code != 200 {
		t.Fatalf("a waiting session just under 10 minutes = %d", r.Code)
	}
	// Completed and cancelled sessions ended at time 0: readable until 120 s, long gone now.
	assertCode(t, completed.status(t, e), 404, "pairing_expired")
	// A cancelled session's pending token is purged two minutes after it stops being readable, and
	// is then unknown; a completed session's token is a store token and keeps answering 404.
	assertCode(t, cancelled.status(t, e), 401, "unknown_device")
	e.clock.Advance(time.Second)
	assertCode(t, waiting.status(t, e), 404, "pairing_expired")
	assertCode(t, e.do(t, "DELETE", "/v1/pair/"+waiting.pairingID, "", bearer(phone.token)), 404, "pairing_expired")
	assertCode(t, waiting.complete(t, e, phone), 404, "pairing_expired")

	// Much later the session is purged and its pending token is simply unknown.
	e.clock.Advance(time.Hour)
	assertCode(t, waiting.status(t, e), 401, "unknown_device")
}

func TestEndedSessionsAreReadableFor120Seconds(t *testing.T) {
	e, phone := claimedEnv(t)
	done, cancelled := newBrowser(t), newBrowser(t)
	done.start(t, e)
	cancelled.start(t, e)
	done.complete(t, e, phone)
	e.do(t, "DELETE", "/v1/pair/"+cancelled.pairingID, "", bearer(cancelled.token))
	e.clock.Advance(119 * time.Second)
	if r := done.status(t, e); r.Code != 200 {
		t.Errorf("completed at 119 s = %d", r.Code)
	}
	if r := cancelled.status(t, e); r.Code != 200 || r.Body.String() != `{"state":"cancelled"}` {
		t.Errorf("cancelled at 119 s = %d %s", r.Code, r.Body)
	}
	e.clock.Advance(time.Second)
	assertCode(t, done.status(t, e), 404, "pairing_expired")
	assertCode(t, cancelled.status(t, e), 404, "pairing_expired")
}

func TestCancelFromEitherSide(t *testing.T) {
	e, phone := claimedEnv(t)
	byPhone, byBrowser, stranger := newBrowser(t), newBrowser(t), newBrowser(t)
	byPhone.start(t, e)
	byBrowser.start(t, e)
	stranger.start(t, e)

	if r := e.do(t, "DELETE", "/v1/pair/"+byPhone.pairingID, "", bearer(phone.token)); r.Code != 204 || r.Body.Len() != 0 {
		t.Fatalf("phone cancel = %d %s", r.Code, r.Body)
	}
	if r := byPhone.status(t, e); r.Body.String() != `{"state":"cancelled"}` {
		t.Fatalf("status after phone cancel = %s", r.Body)
	}
	assertCode(t, e.do(t, "DELETE", "/v1/pair/"+byBrowser.pairingID, "", bearer(stranger.token)), 403, "forbidden")
	if r := e.do(t, "DELETE", "/v1/pair/"+byBrowser.pairingID, "", bearer(byBrowser.token)); r.Code != 204 {
		t.Fatalf("browser cancel = %d %s", r.Code, r.Body)
	}
	if r := byBrowser.status(t, e); r.Body.String() != `{"state":"cancelled"}` {
		t.Fatalf("status after browser cancel = %s", r.Body)
	}
	// Cancelling again changes nothing and answers 204; so does cancelling a completed session.
	if r := e.do(t, "DELETE", "/v1/pair/"+byBrowser.pairingID, "", bearer(byBrowser.token)); r.Code != 204 {
		t.Fatalf("second cancel = %d", r.Code)
	}
	stranger.complete(t, e, phone)
	if r := e.do(t, "DELETE", "/v1/pair/"+stranger.pairingID, "", bearer(phone.token)); r.Code != 204 {
		t.Fatalf("cancel of a completed session = %d", r.Code)
	}
	if r := stranger.status(t, e); !strings.Contains(r.Body.String(), `"state":"completed"`) {
		t.Fatalf("a cancel changed a completed session: %s", r.Body)
	}
	// The completed browser may also cancel its own readable session.
	if r := e.do(t, "DELETE", "/v1/pair/"+stranger.pairingID, "", bearer(stranger.token)); r.Code != 204 {
		t.Fatalf("browser cancel after completion = %d", r.Code)
	}
	unknown := specenc.EncodeB64(bytes.Repeat([]byte{9}, 32))
	assertCode(t, e.do(t, "DELETE", "/v1/pair/"+unknown, "", bearer(phone.token)), 404, "pairing_expired")
	// A cancelled session cannot complete.
	assertCode(t, byPhone.complete(t, e, phone), 409, "pairing_state")
}

func TestPendingTokenIsConfinedToItsSession(t *testing.T) {
	e, phone := claimedEnv(t)
	a, b := newBrowser(t), newBrowser(t)
	a.start(t, e)
	b.start(t, e)
	// Another session's status, and routes that need a phone or an active browser.
	assertCode(t, e.do(t, "GET", "/v1/pair/"+b.pairingID+"/status", "", bearer(a.token)), 403, "forbidden")
	assertCode(t, e.do(t, "GET", "/v1/devices", "", bearer(a.token)), 403, "forbidden")
	assertCode(t, e.do(t, "POST", "/v1/pair/"+a.pairingID+"/complete", string(webpair.CompleteRequest{}.Encode()), bearer(a.token)), 403, "forbidden")
	// The phone's token is not a browser token for a status read.
	assertCode(t, e.do(t, "GET", "/v1/pair/"+a.pairingID+"/status", "", bearer(phone.token)), 403, "forbidden")
	// An active browser that is not this session's browser cannot read it either.
	other := newBrowser(t)
	other.start(t, e)
	other.complete(t, e, phone)
	assertCode(t, e.do(t, "GET", "/v1/pair/"+a.pairingID+"/status", "", bearer(other.token)), 403, "forbidden")
	// Also: a pending token that is merely unknown, or none at all.
	assertCode(t, e.do(t, "GET", "/v1/pair/"+a.pairingID+"/status", "", bearer(strings.Repeat("A", 43))), 401, "unknown_device")
	assertCode(t, e.do(t, "GET", "/v1/pair/"+a.pairingID+"/status", "", nil), 401, "unauthorized")
}

func TestMismatchedPhoneIs422(t *testing.T) {
	e, phone := claimedEnv(t)
	b := newBrowser(t)
	b.start(t, e)
	for name, change := range map[string]func(*webpair.PhonePayload){
		"installation": func(p *webpair.PhonePayload) { p.InstallationID = "123e4567-e89b-42d3-a456-426614174000" },
		"device":       func(p *webpair.PhonePayload) { p.PhoneDeviceID = "123e4567-e89b-42d3-a456-426614174000" },
		"inbox key":    func(p *webpair.PhonePayload) { p.PhoneInboxPublicKey = randomKey(t) },
		"signing key":  func(p *webpair.PhonePayload) { p.PhoneSigningPublicKey = randomKey(t) },
	} {
		forged := phone
		change(&forged.payload)
		assertCode(t, b.complete(t, e, forged), 422, "invalid_payload")
		t.Log(name)
	}
	if browserCount(t, e) != 0 {
		t.Fatal("a mismatching phone registered a browser")
	}
	// The session is still waiting and completes normally.
	if r := b.complete(t, e, phone); r.Code != 204 {
		t.Fatalf("complete after mismatches = %d %s", r.Code, r.Body)
	}
	// Member order in the phone payload does not matter (item 8).
	shuffled := newBrowser(t)
	shuffled.start(t, e)
	mac, _ := webpair.ConfirmationMAC(shuffled.qr(), phone.payload)
	p := phone.payload
	body := `{"phone":{"v":1,"protocol":"ln-web-pair","phone_signing_public_key":"` + p.PhoneSigningPublicKey +
		`","phone_inbox_public_key":"` + p.PhoneInboxPublicKey + `","phone_device_id":"` + p.PhoneDeviceID +
		`","installation_id":"` + p.InstallationID + `"},"confirmation_mac":"` + mac + `"}`
	if r := e.do(t, "POST", "/v1/pair/"+shuffled.pairingID+"/complete", body, bearer(phone.token)); r.Code != 204 {
		t.Fatalf("shuffled members = %d %s", r.Code, r.Body)
	}
}

func TestCompleteBodyErrors(t *testing.T) {
	e, phone := claimedEnv(t)
	b := newBrowser(t)
	b.start(t, e)
	post := func(body string) *httptest.ResponseRecorder {
		return e.do(t, "POST", "/v1/pair/"+b.pairingID+"/complete", body, bearer(phone.token))
	}
	assertCode(t, post(`{}`), 400, "bad_request")
	assertCode(t, post(`nope`), 400, "bad_request")
	good := string(webpair.CompleteRequest{ConfirmationMAC: strings.Repeat("A", 43), Phone: phone.payload}.Encode())
	assertCode(t, post(strings.Replace(good, strings.Repeat("A", 43), "short", 1)), 422, "invalid_payload")
	if r := post(good); r.Code != 204 { // the server never checks the MAC value
		t.Fatalf("complete = %d %s", r.Code, r.Body)
	}
	assertCode(t, post(good), 409, "pairing_state")
	unknown := specenc.EncodeB64(bytes.Repeat([]byte{9}, 32))
	assertCode(t, e.do(t, "POST", "/v1/pair/"+unknown+"/complete", good, bearer(phone.token)), 404, "pairing_expired")
	assertCode(t, e.do(t, "POST", "/v1/pair/bad/complete", good, bearer(phone.token)), 404, "not_found")
}

func TestConcurrentCompletesGiveOneWinner(t *testing.T) {
	e, phone := claimedEnv(t)
	b := newBrowser(t)
	b.start(t, e)
	mac, _ := webpair.ConfirmationMAC(b.qr(), phone.payload)
	body := string(webpair.CompleteRequest{ConfirmationMAC: mac, Phone: phone.payload}.Encode())
	codes := make([]int, 6)
	var wg sync.WaitGroup
	for index := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[index] = e.do(t, "POST", "/v1/pair/"+b.pairingID+"/complete", body, bearer(phone.token)).Code
		}()
	}
	wg.Wait()
	wins, conflicts := 0, 0
	for _, code := range codes {
		switch code {
		case http.StatusNoContent:
			wins++
		case http.StatusConflict:
			conflicts++
		}
	}
	if wins != 1 || conflicts != len(codes)-1 || browserCount(t, e) != 1 {
		t.Fatalf("statuses %v, browsers %d", codes, browserCount(t, e))
	}
}

func TestBrowserLimits(t *testing.T) {
	t.Run("ninth waiting session", func(t *testing.T) {
		e, _ := claimedEnv(t)
		sessions := make([]*browser, 0, 9)
		for range 8 {
			b := newBrowser(t)
			if r := b.start(t, e); r.Code != 200 {
				t.Fatalf("start = %d %s", r.Code, r.Body)
			}
			sessions = append(sessions, b)
		}
		assertCode(t, newBrowser(t).start(t, e), 429, "rate_limited")
		// A cancelled session does not count.
		e.do(t, "DELETE", "/v1/pair/"+sessions[0].pairingID, "", bearer(sessions[0].token))
		if r := newBrowser(t).start(t, e); r.Code != 200 {
			t.Fatalf("start after a cancel = %d %s", r.Code, r.Body)
		}
		// And a waiting session that expired does not count.
		e.clock.Advance(11 * time.Minute)
		if r := newBrowser(t).start(t, e); r.Code != 200 {
			t.Fatalf("start after expiry = %d %s", r.Code, r.Body)
		}
	})
	t.Run("start counts active browsers and waiting sessions", func(t *testing.T) {
		e, _ := claimedEnv(t)
		insertBrowsers(t, e, 14)
		if r := newBrowser(t).start(t, e); r.Code != 200 {
			t.Fatalf("15th = %d", r.Code)
		}
		if r := newBrowser(t).start(t, e); r.Code != 200 { // 14 active + 1 waiting = 15 < 16
			t.Fatalf("16th = %d", r.Code)
		}
		assertCode(t, newBrowser(t).start(t, e), 409, "too_many_devices") // 14 + 2 = 16
	})
	t.Run("revoked browsers do not count", func(t *testing.T) {
		e, _ := claimedEnv(t)
		insertBrowsers(t, e, 16)
		assertCode(t, newBrowser(t).start(t, e), 409, "too_many_devices")
		if _, err := rawDB(t, e).ExecContext(t.Context(), `UPDATE devices SET revoked_at_ms = 5 WHERE rowid = (SELECT MIN(rowid) FROM devices WHERE kind = 'browser' AND revoked_at_ms IS NULL)`); err != nil {
			t.Fatal(err)
		}
		if r := newBrowser(t).start(t, e); r.Code != 200 {
			t.Fatalf("start with a revoked slot = %d", r.Code)
		}
	})
	t.Run("completion counts active browsers only", func(t *testing.T) {
		e, phone := claimedEnv(t)
		insertBrowsers(t, e, 14)
		first, second := newBrowser(t), newBrowser(t)
		first.start(t, e)
		second.start(t, e)
		insertBrowsers(t, e, 2) // two more appear after both sessions started: 16 active
		assertCode(t, first.complete(t, e, phone), 409, "too_many_devices")
		if browserCount(t, e) != 16 {
			t.Fatalf("browsers = %d", browserCount(t, e))
		}
		// The session is still waiting: it completes once a slot frees up.
		if _, err := rawDB(t, e).ExecContext(t.Context(), `UPDATE devices SET revoked_at_ms = 5 WHERE rowid = (SELECT MIN(rowid) FROM devices WHERE kind = 'browser' AND revoked_at_ms IS NULL)`); err != nil {
			t.Fatal(err)
		}
		if r := first.complete(t, e, phone); r.Code != 204 {
			t.Fatalf("complete with a free slot = %d %s", r.Code, r.Body)
		}
		assertCode(t, second.complete(t, e, phone), 409, "too_many_devices")
	})
}

func TestResetDuringPairingKillsTheSession(t *testing.T) {
	e, oldPhone := claimedEnv(t)
	b := newBrowser(t)
	b.start(t, e)

	// Another process runs `lnweb reset`, and a new phone claims the installation.
	_, newSetup, err := e.store.Reset(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	e.setup = newSetup
	newPhone := claimPhone(t, e)
	if newPhone.payload.InstallationID == oldPhone.payload.InstallationID {
		t.Fatal("the installation ID survived a reset")
	}
	// The old phone's token is gone.
	assertCode(t, b.complete(t, e, oldPhone), 401, "unknown_device")
	// The new phone cannot complete the old session, whatever it sends.
	assertCode(t, b.complete(t, e, newPhone), 404, "pairing_expired")
	forged := newPhone
	forged.payload.InstallationID = oldPhone.payload.InstallationID
	assertCode(t, b.complete(t, e, forged), 422, "invalid_payload")
	if browserCount(t, e) != 0 {
		t.Fatal("a browser was registered on the new installation")
	}
}

func TestPendingTokenAuthenticatesBeforeCompletionOnly(t *testing.T) {
	e, phone := claimedEnv(t)
	b := newBrowser(t)
	b.start(t, e)
	// Before completion the token is not in the store: a revoke-style route would see no row.
	var count int
	hashRaw, _ := specenc.DecodeB64(b.token, 32)
	hash := sha256.Sum256(hashRaw)
	if err := rawDB(t, e).QueryRowContext(t.Context(), `SELECT COUNT(*) FROM devices WHERE token_sha256 = ?`, hash[:]).Scan(&count); err != nil || count != 0 {
		t.Fatalf("pending token in the database: %d %v", count, err)
	}
	b.complete(t, e, phone)
	if err := rawDB(t, e).QueryRowContext(t.Context(), `SELECT COUNT(*) FROM devices WHERE token_sha256 = ?`, hash[:]).Scan(&count); err != nil || count != 1 {
		t.Fatalf("completed token missing from the database: %d %v", count, err)
	}
}

func TestPairStartCapsWaitingSessionsPerSource(t *testing.T) {
	e, _ := claimedEnv(t)
	peer := freshRemote()
	for range 2 {
		r := e.do(t, "POST", "/v1/pair/start", newBrowser(t).startBody(), map[string]string{"X-Remote": peer})
		if r.Code != 200 {
			t.Fatalf("expected 200 for first two waiting sessions, got %d %s", r.Code, r.Body)
		}
	}
	// A third waiting session from the same rate-limit key gets 429 rate_limited (F-05).
	assertCode(t, e.do(t, "POST", "/v1/pair/start", newBrowser(t).startBody(), map[string]string{"X-Remote": peer}), 429, "rate_limited")
	// Another device can still open a pairing session.
	if r := newBrowser(t).start(t, e); r.Code != 200 {
		t.Fatalf("other device blocked: %d %s", r.Code, r.Body)
	}
}
