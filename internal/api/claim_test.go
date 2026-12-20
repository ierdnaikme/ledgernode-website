package api_test

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/api"
	"github.com/ierdnaikme/ledgernode-website/internal/events"
	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/pairing"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"

	_ "modernc.org/sqlite" // the tests edit the database file directly
)

type env struct {
	handler http.Handler
	dir     string
	logs    *lockedBuffer
	setup   string // the current setup token text
	store   *store.Store
	clock   *fakeClock
	hook    *recordingHook
	hub     *events.Hub
	routes  []httpx.Route

	printMutex sync.Mutex
	printed    []string // setup tokens handed to the printer by a wipe
}

func (e *env) printSetup(token string) {
	e.printMutex.Lock()
	defer e.printMutex.Unlock()
	e.printed = append(e.printed, token)
}

func (e *env) printedTokens() []string {
	e.printMutex.Lock()
	defer e.printMutex.Unlock()

	return append([]string(nil), e.printed...)
}

// recordingHook is the events hook; tests read what was published.
type recordingHook struct {
	mutex    sync.Mutex
	versions []int64
	hub      *events.Hub // also forwards to the real hub, as serve wires it
}

func (h *recordingHook) SnapshotPublished(version int64) {
	h.mutex.Lock()
	h.versions = append(h.versions, version)
	h.mutex.Unlock()
	if h.hub != nil {
		h.hub.SnapshotPublished(version)
	}
}

func (h *recordingHook) published() []int64 {
	h.mutex.Lock()
	defer h.mutex.Unlock()

	return append([]int64(nil), h.versions...)
}

// lockedBuffer is a log sink that the test can read while the server writes.
type lockedBuffer struct {
	mutex  sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mutex.Lock()
	defer b.mutex.Unlock()

	return b.buffer.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mutex.Lock()
	defer b.mutex.Unlock()

	return b.buffer.String()
}

type fakeClock struct {
	mutex sync.Mutex
	now   time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mutex.Lock()
	defer c.mutex.Unlock()

	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	c.now = c.now.Add(d)
}

// newEnv makes an unclaimed installation whose setup token is setup (random when empty).
func newEnv(t *testing.T, setup string) *env { return newEnvPing(t, setup, time.Hour) }

// newEnvPing is newEnv with the event streams' ping interval.
func newEnvPing(t *testing.T, setup string, ping time.Duration) *env {
	t.Helper()
	dir := t.TempDir()
	database, err := store.Open(t.Context(), dir, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if setup == "" {
		setup, _, err = database.StartUp(t.Context(), "localhost:1")
		if err != nil {
			t.Fatal(err)
		}
	} else if raw, ok := specenc.DecodeB64(setup, 32); ok {
		// A test-only edit of the file, so the store has no hook for it.
		db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, store.FileName)+"?_pragma=busy_timeout(5000)")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = db.Close() }()
		hash := sha256.Sum256(raw)
		if _, err := db.ExecContext(t.Context(), `UPDATE installation SET setup_token_sha256 = ?`, hash[:]); err != nil {
			t.Fatal(err)
		}
	}
	logs := &lockedBuffer{}
	hook := &recordingHook{}
	hub := events.New()
	hook.hub = hub
	clock := &fakeClock{now: time.Unix(1_800_000_000, 0)}
	sessions := pairing.New(clock.Now)
	e := &env{dir: dir, logs: logs, setup: setup, store: database, clock: clock, hook: hook, hub: hub}
	e.routes = api.Routes(api.Deps{
		Backend: database, Sessions: sessions, Events: hook, Hub: hub, StoreAuth: database, PingInterval: ping,
		SetupAddress: e.printSetup,
	})
	handler, err := httpx.New(httpx.Config{
		Assets: fstest.MapFS{}, Routes: e.routes, Auth: sessions.Authenticator(database),
		Logger: slog.New(slog.NewTextHandler(logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}

	e.handler = handler

	return e
}

func (e *env) do(t *testing.T, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var reader *strings.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	var request *http.Request
	if reader != nil {
		request = httptest.NewRequestWithContext(t.Context(), method, path, reader)
	} else {
		request = httptest.NewRequestWithContext(t.Context(), method, path, nil)
	}
	request.Host = "localhost:8080"
	request.RemoteAddr = "127.0.0.1:4000"
	if remote, ok := headers["X-Remote"]; ok { // test-only: pick the rate-limit identity
		request.RemoteAddr = remote
		delete(headers, "X-Remote")
	}
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	recorder := httptest.NewRecorder()
	e.handler.ServeHTTP(recorder, request)

	return recorder
}

const (
	inboxKey   = "BJIEbP57071tx2b7g9CGlm1NsjlKutJSA574WnreUfA6reFKwNr6fVLSPfL1KdZKmwUeuj8GarlZxDMsvPqJDuc"
	signingKey = "BJNOC86ik4WIxn1n8nvPmX4BaWiC1i2TxQ75U3VwErlabBjhMxKkgstE7EfE6yl7fJshP7u_6o3NirTy0hsyYbk"
)

func claimBody(token string) string { return claimBodyKeys(token, inboxKey, signingKey) }

func claimBodyKeys(token, inbox, signing string) string {
	return string(webpair.ClaimRequest{PhoneInboxPublicKey: inbox, PhoneSigningPublicKey: signing, SetupToken: token}.Encode())
}

func errorBody(code string) string { return `{"error":"` + code + `"}` }

func TestClaimSucceeds(t *testing.T) {
	e := newEnv(t, "")
	recorder := e.do(t, "POST", "/v1/claim", claimBody(e.setup), nil)
	if recorder.Code != 200 {
		t.Fatalf("status %d: %s", recorder.Code, recorder.Body)
	}
	var members []string
	decoder := json.NewDecoder(strings.NewReader(recorder.Body.String()))
	_, _ = decoder.Token()
	for decoder.More() {
		name, _ := decoder.Token()
		members = append(members, name.(string))
		_, _ = decoder.Token()
	}
	if strings.Join(members, ",") != "installation_id,phone_device_id,token" {
		t.Fatalf("members = %v (body %s)", members, recorder.Body)
	}
	var answer struct {
		InstallationID string `json:"installation_id"`
		PhoneDeviceID  string `json:"phone_device_id"`
		Token          string `json:"token"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	if !specenc.ValidUUID(answer.InstallationID) || !specenc.ValidUUID(answer.PhoneDeviceID) ||
		answer.InstallationID == answer.PhoneDeviceID || answer.InstallationID[14] != '4' {
		t.Errorf("ids: %+v", answer)
	}
	tokenRaw, ok := specenc.DecodeB64(answer.Token, 32)
	if !ok {
		t.Fatalf("token %q", answer.Token)
	}

	// The database holds the hash only, the phone row and a claimed installation.
	db, err := sql.Open("sqlite", "file:"+filepath.Join(e.dir, store.FileName))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	var id, kind, label string
	var signing, recipient, hash []byte
	if err := db.QueryRowContext(t.Context(), `SELECT device_id, kind, label, signing_public_key, recipient_public_key,
		token_sha256 FROM devices`).Scan(&id, &kind, &label, &signing, &recipient, &hash); err != nil {
		t.Fatal(err)
	}
	wantHash := sha256.Sum256(tokenRaw)
	wantSigning, _ := specenc.DecodeB64(signingKey, 65)
	wantInbox, _ := specenc.DecodeB64(inboxKey, 65)
	if id != answer.PhoneDeviceID || kind != "phone" || label != "iPhone" || !bytes.Equal(signing, wantSigning) ||
		!bytes.Equal(recipient, wantInbox) || !bytes.Equal(hash, wantHash[:]) {
		t.Errorf("phone row: %s %s %s", id, kind, label)
	}
	var state, installationID string
	var setupHash sql.NullString
	var claimedAt sql.NullInt64
	if err := db.QueryRowContext(t.Context(), `SELECT state, installation_id, setup_token_sha256, claimed_at_ms FROM installation`).
		Scan(&state, &installationID, &setupHash, &claimedAt); err != nil {
		t.Fatal(err)
	}
	if state != "claimed" || installationID != answer.InstallationID || setupHash.Valid || !claimedAt.Valid {
		t.Errorf("installation: %s %s %v %v", state, installationID, setupHash, claimedAt)
	}
	if got := e.do(t, "GET", "/v1/status", "", nil).Body.String(); got != `{"state":"claimed"}` {
		t.Errorf("status = %s", got)
	}

	// The issued token works on GET /v1/devices; a garbage one does not.
	devices := e.do(t, "GET", "/v1/devices", "", map[string]string{"Authorization": "Bearer " + answer.Token})
	if devices.Code != 200 || devices.Body.String() != "[]" {
		t.Errorf("devices = %d %s", devices.Code, devices.Body)
	}
	garbage := e.do(t, "GET", "/v1/devices", "", map[string]string{"Authorization": "Bearer " + strings.Repeat("A", 43)})
	if garbage.Code != 401 || garbage.Body.String() != errorBody("unknown_device") {
		t.Errorf("garbage = %d %s", garbage.Code, garbage.Body)
	}
	none := e.do(t, "GET", "/v1/devices", "", nil)
	if none.Code != 401 || none.Body.String() != errorBody("unauthorized") {
		t.Errorf("no token = %d %s", none.Code, none.Body)
	}

	// Nothing secret reached the log.
	logs := e.logs.String()
	for _, secret := range []string{e.setup, answer.Token, specenc.EncodeB64(wantHash[:]), inboxKey, signingKey} {
		if strings.Contains(logs, secret) {
			t.Errorf("log holds %q", secret)
		}
	}
	if !strings.Contains(logs, `route="POST /v1/claim" status=200`) {
		t.Errorf("claim not logged: %s", logs)
	}
}

func TestClaimErrors(t *testing.T) {
	e := newEnv(t, "")
	wrong := specenc.EncodeB64(bytes.Repeat([]byte{1}, 32))
	if r := e.do(t, "POST", "/v1/claim", claimBody(wrong), nil); r.Code != 401 || r.Body.String() != errorBody("bad_setup_token") {
		t.Fatalf("wrong token = %d %s", r.Code, r.Body)
	}
	if r := e.do(t, "POST", "/v1/claim", claimBody(e.setup), nil); r.Code != 200 {
		t.Fatalf("claim = %d %s", r.Code, r.Body)
	}
	// Claimed beats the token check: a wrong and a right token both give 409.
	for _, token := range []string{e.setup, wrong} {
		if r := e.do(t, "POST", "/v1/claim", claimBody(token), nil); r.Code != 409 || r.Body.String() != errorBody("already_claimed") {
			t.Fatalf("second claim = %d %s", r.Code, r.Body)
		}
	}
	// The payload check comes before the claimed check.
	if r := e.do(t, "POST", "/v1/claim", `{"v":1}`, nil); r.Code != 400 {
		t.Fatalf("bad payload on a claimed installation = %d", r.Code)
	}
}

func TestClaimOriginAndMedia(t *testing.T) {
	e := newEnv(t, "")
	body := claimBody(e.setup)
	if r := e.do(t, "POST", "/v1/claim", body, map[string]string{"Origin": "https://evil.example"}); r.Code != 403 {
		t.Fatalf("foreign origin = %d", r.Code)
	}
	if r := e.do(t, "POST", "/v1/claim", body, map[string]string{"Content-Type": "text/plain"}); r.Code != 415 {
		t.Fatalf("text/plain = %d", r.Code)
	}
	if r := e.do(t, "POST", "/v1/claim", body+strings.Repeat(" ", 4096), nil); r.Code != 413 {
		t.Fatalf("oversized = %d", r.Code)
	}
	if r := e.do(t, "POST", "/v1/claim", body, map[string]string{"Origin": "http://localhost:8080"}); r.Code != 200 {
		t.Fatalf("own origin = %d %s", r.Code, r.Body)
	}
}

func TestClaimIsStrictRateLimited(t *testing.T) {
	e := newEnv(t, "")
	wrong := claimBody(specenc.EncodeB64(bytes.Repeat([]byte{1}, 32)))
	for index := 1; index <= 6; index++ {
		if r := e.do(t, "POST", "/v1/claim", wrong, nil); r.Code != 401 {
			t.Fatalf("claim %d = %d", index, r.Code)
		}
	}
	if r := e.do(t, "POST", "/v1/claim", claimBody(e.setup), nil); r.Code != 429 || r.Body.String() != errorBody("rate_limited") {
		t.Fatalf("seventh claim = %d %s", r.Code, r.Body)
	}
}

func TestConcurrentClaimsOnlyOneWins(t *testing.T) {
	for round := range 15 {
		e := newEnv(t, "")
		body := claimBody(e.setup)
		codes := make([]int, 4)
		var wg sync.WaitGroup
		for index := range codes {
			wg.Add(1)
			go func() {
				defer wg.Done()
				request := httptest.NewRequestWithContext(t.Context(), "POST", "/v1/claim", strings.NewReader(body))
				request.Header.Set("Content-Type", "application/json")
				request.RemoteAddr = "127.0.0.1:" + strconv.Itoa(4000+index)
				recorder := httptest.NewRecorder()
				e.handler.ServeHTTP(recorder, request)
				codes[index] = recorder.Code
			}()
		}
		wg.Wait()
		wins, conflicts := 0, 0
		for _, code := range codes {
			switch code {
			case 200:
				wins++
			case 409:
				conflicts++
			}
		}
		if wins != 1 || conflicts != len(codes)-1 {
			t.Fatalf("round %d: statuses %v, want exactly one 200 and the rest 409", round, codes)
		}
		db, err := sql.Open("sqlite", "file:"+filepath.Join(e.dir, store.FileName))
		if err != nil {
			t.Fatal(err)
		}
		var phones int
		if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM devices`).Scan(&phones); err != nil || phones != 1 {
			t.Fatalf("devices = %d, %v", phones, err)
		}
		_ = db.Close()
	}
}

// TestClaimVectors runs every claim_request vector through the route on a fresh store whose setup
// token equals the vector's.
func TestClaimVectors(t *testing.T) {
	data, err := os.ReadFile("../../spec/vectors/claim-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Cases []struct {
			Name   string `json:"name"`
			Kind   string `json:"kind"`
			Input  string `json:"input"`
			Expect struct {
				OK   bool   `json:"ok"`
				Code string `json:"code"`
			} `json:"expect"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	checked := 0
	for _, c := range vectors.Cases {
		if c.Kind != "claim_request" {
			continue
		}
		var token string
		var probe struct {
			SetupToken string `json:"setup_token"`
		}
		if json.Unmarshal([]byte(c.Input), &probe) == nil {
			token = probe.SetupToken
		}
		e := newEnv(t, token)
		body := c.Input
		if body == "" {
			body = " "
		}
		want := 422
		switch {
		case c.Expect.OK:
			want = 200
		case c.Expect.Code == webpair.CodeMalformed:
			want = 400
		}
		recorder := e.do(t, "POST", "/v1/claim", body, nil)
		if recorder.Code != want {
			t.Errorf("%s: status %d, want %d (%s)", c.Name, recorder.Code, want, recorder.Body)
		}
		checked++
	}
	if checked < 30 {
		t.Fatalf("only %d vectors ran", checked)
	}
}
