package api_test

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// rig is a claimed installation with a phone that can sign and one active browser.
type rig struct {
	e       *env
	phone   phoneClient
	signer  *ecdsa.PrivateKey
	browser *browser
	reader  mirrorenv.BrowserKey
}

func newRig(t *testing.T) *rig { return newRigPing(t, time.Hour) }

func newRigPing(t *testing.T, ping time.Duration) *rig {
	t.Helper()
	signer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signingPub, err := signer.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}
	e := newEnvPing(t, "", ping)
	phone := claimPhoneKeys(t, e, inboxKey, specenc.EncodeB64(signingPub))
	b := newBrowser(t)
	if r := b.start(t, e); r.Code != 200 {
		t.Fatalf("start = %d", r.Code)
	}
	if r := b.complete(t, e, phone); r.Code != 204 {
		t.Fatalf("complete = %d %s", r.Code, r.Body)
	}
	recipient, _ := specenc.DecodeB64(b.recipient, 65)

	return &rig{e: e, phone: phone, signer: signer, browser: b, reader: mirrorenv.BrowserKey{DeviceID: b.deviceID, PublicKey: recipient}}
}

func (r *rig) seal(t *testing.T, version int64, content []byte) []byte {
	t.Helper()
	if content == nil {
		content = []byte(`{"v":` + strconv.FormatInt(version, 10) + `}`)
	}
	envelope, err := mirrorenv.Seal(mirrorenv.SealInput{
		InstallationID: r.phone.payload.InstallationID, Version: version, CreatedAtMs: 1790000000000,
		Recipients: []mirrorenv.BrowserKey{r.reader}, Content: content,
	}, r.signer)
	if err != nil {
		t.Fatal(err)
	}

	return envelope
}

func (r *rig) put(t *testing.T, envelope []byte, extra map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	headers := map[string]string{"Authorization": "Bearer " + r.phone.token, "Content-Type": "application/octet-stream"}
	for name, value := range extra {
		headers[name] = value
	}
	request := httptest.NewRequestWithContext(t.Context(), "PUT", "/v1/snapshot", bytes.NewReader(envelope))
	request.Host = "localhost:8080"
	request.RemoteAddr = "127.0.0.1:4000"
	for name, value := range headers {
		if value != "-" {
			request.Header.Set(name, value)
		}
	}
	recorder := httptest.NewRecorder()
	r.e.handler.ServeHTTP(recorder, request)

	return recorder
}

func (r *rig) get(t *testing.T, token string, extra map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	headers := map[string]string{"Authorization": "Bearer " + token}
	for name, value := range extra {
		headers[name] = value
	}

	return r.e.do(t, "GET", "/v1/snapshot", "", headers)
}

func conflictBody(current int64) string {
	return `{"current_version":` + strconv.FormatInt(current, 10) + `,"error":"version_conflict"}`
}

func slots(t *testing.T, e *env) map[string]int64 {
	t.Helper()
	rows, err := rawDB(t, e).QueryContext(t.Context(), `SELECT slot, version FROM snapshots`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]int64{}
	for rows.Next() {
		var slot string
		var version int64
		if err := rows.Scan(&slot, &version); err != nil {
			t.Fatal(err)
		}
		out[slot] = version
	}

	return out
}

func TestSnapshotRoundTrip(t *testing.T) {
	r := newRig(t)
	assertCode(t, r.get(t, r.browser.token, nil), 404, "no_snapshot")

	one := r.seal(t, 1, nil)
	if got := r.put(t, one, map[string]string{"If-None-Match": "*"}); got.Code != 200 || got.Body.String() != `{"version":1}` {
		t.Fatalf("first PUT = %d %s", got.Code, got.Body)
	}
	if got := r.e.hook.published(); len(got) != 1 || got[0] != 1 {
		t.Fatalf("hook = %v", got)
	}
	got := r.get(t, r.browser.token, nil)
	assertSecurity(t, got)
	if got.Code != 200 || !bytes.Equal(got.Body.Bytes(), one) || got.Header().Get("ETag") != `"1"` ||
		got.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("GET = %d etag %q type %q", got.Code, got.Header().Get("ETag"), got.Header().Get("Content-Type"))
	}

	// 304 keeps the headers and sends no body.
	not := r.get(t, r.browser.token, map[string]string{"If-None-Match": `"1"`})
	assertSecurity(t, not)
	if not.Code != 304 || not.Body.Len() != 0 || not.Header().Get("ETag") != `"1"` {
		t.Fatalf("304 = %d %q etag %q", not.Code, not.Body, not.Header().Get("ETag"))
	}
	// Another version, and every malformed If-None-Match, send the whole envelope.
	for _, value := range []string{`"2"`, `W/"1"`, `"1", "2"`, `*`, `1`, `"01"`, ``, `"1" `} {
		if got := r.get(t, r.browser.token, map[string]string{"If-None-Match": value}); got.Code != 200 || !bytes.Equal(got.Body.Bytes(), one) {
			t.Errorf("If-None-Match %q: %d", value, got.Code)
		}
	}

	two := r.seal(t, 2, nil)
	if got := r.put(t, two, map[string]string{"If-Match": `"1"`}); got.Code != 200 || got.Body.String() != `{"version":2}` {
		t.Fatalf("second PUT = %d %s", got.Code, got.Body)
	}
	if s := slots(t, r.e); len(s) != 2 || s["latest"] != 2 || s["previous"] != 1 {
		t.Fatalf("slots = %v", s)
	}
	three := r.seal(t, 3, nil)
	if got := r.put(t, three, map[string]string{"If-Match": `"2"`}); got.Code != 200 {
		t.Fatalf("third PUT = %d %s", got.Code, got.Body)
	}
	if s := slots(t, r.e); len(s) != 2 || s["latest"] != 3 || s["previous"] != 2 {
		t.Fatalf("slots after three = %v", s)
	}
	// A skip in versions is fine.
	if got := r.put(t, r.seal(t, 10, nil), map[string]string{"If-Match": `"3"`}); got.Code != 200 {
		t.Fatalf("skip PUT = %d", got.Code)
	}
	if v := r.e.hook.published(); len(v) != 4 || v[3] != 10 {
		t.Fatalf("hook = %v", v)
	}
}

func TestSnapshotConflicts(t *testing.T) {
	r := newRig(t)
	two := r.seal(t, 2, nil)
	// An empty slot: If-Match fails with current_version 0.
	if got := r.put(t, two, map[string]string{"If-Match": `"1"`}); got.Code != 412 || got.Body.String() != conflictBody(0) {
		t.Fatalf("If-Match on an empty slot = %d %s", got.Code, got.Body)
	}
	if got := r.put(t, two, map[string]string{"If-None-Match": "*"}); got.Code != 200 {
		t.Fatalf("PUT = %d %s", got.Code, got.Body)
	}
	for name, test := range map[string]struct {
		envelope []byte
		headers  map[string]string
	}{
		"first-write precondition on a filled slot": {r.seal(t, 3, nil), map[string]string{"If-None-Match": "*"}},
		"stale If-Match":                    {r.seal(t, 3, nil), map[string]string{"If-Match": `"1"`}},
		"future If-Match":                   {r.seal(t, 3, nil), map[string]string{"If-Match": `"9"`}},
		"replaying an older envelope":       {r.seal(t, 1, nil), map[string]string{"If-Match": `"2"`}},
		"the same version again":            {r.seal(t, 2, nil), map[string]string{"If-Match": `"2"`}},
		"garbage with a stale precondition": {[]byte("junk"), map[string]string{"If-Match": `"1"`}},
	} {
		got := r.put(t, test.envelope, test.headers)
		if got.Code != 412 || got.Body.String() != conflictBody(2) {
			t.Errorf("%s: %d %s", name, got.Code, got.Body)
		}
	}
	if s := slots(t, r.e); len(s) != 1 || s["latest"] != 2 {
		t.Fatalf("slots = %v", s)
	}
	if len(r.e.hook.published()) != 1 {
		t.Fatalf("hook fired on a failed PUT: %v", r.e.hook.published())
	}
}

func TestSnapshotRequestRules(t *testing.T) {
	r := newRig(t)
	one := r.seal(t, 1, nil)
	// Step 1: the token.
	noToken := r.e.do(t, "PUT", "/v1/snapshot", string(one), map[string]string{"Content-Type": "application/octet-stream"})
	assertCode(t, noToken, 401, "unauthorized")
	assertCode(t, r.put(t, one, map[string]string{"Authorization": "Bearer " + r.browser.token, "If-None-Match": "*"}), 403, "forbidden")
	assertCode(t, r.put(t, one, map[string]string{"Authorization": "Bearer " + strings.Repeat("A", 43), "If-None-Match": "*"}), 401, "unknown_device")
	// Step 2: presence.
	assertCode(t, r.put(t, one, nil), 428, "precondition_required")
	assertCode(t, r.put(t, one, map[string]string{"If-Match": `"1"`, "If-None-Match": "*"}), 400, "bad_request")
	// Step 3: media type, then size.
	assertCode(t, r.put(t, one, map[string]string{"If-None-Match": "*", "Content-Type": "application/json"}), 415, "unsupported_media_type")
	assertCode(t, r.put(t, one, map[string]string{"If-None-Match": "*", "Content-Type": "-"}), 415, "unsupported_media_type")
	request := httptest.NewRequestWithContext(t.Context(), "PUT", "/v1/snapshot", bytes.NewReader(one))
	request.Host, request.RemoteAddr = "localhost:8080", "127.0.0.1:4000"
	request.ContentLength = httpx.MaxSnapshotBody + 1
	request.Header.Set("Authorization", "Bearer "+r.phone.token)
	request.Header.Set("Content-Type", "application/octet-stream")
	request.Header.Set("If-None-Match", "*")
	recorder := httptest.NewRecorder()
	r.e.handler.ServeHTTP(recorder, request)
	assertCode(t, recorder, 413, "payload_too_large")
	// 415 comes before the malformed-precondition 400 of step 4.
	assertCode(t, r.put(t, one, map[string]string{"If-Match": "3", "Content-Type": "text/plain"}), 415, "unsupported_media_type")
	// Step 4: a malformed value is a 400.
	for _, value := range []string{`3`, `W/"3"`, `"03"`, `"0"`, `"-1"`, `"+1"`, `"1", "2"`, `""`, `"1.0"`, ` "1"`, `*`, `"9007199254740992"`, `"abc"`} {
		assertCode(t, r.put(t, one, map[string]string{"If-Match": value}), 400, "bad_request")
	}
	for _, value := range []string{`"1"`, `W/*`, `* `, `**`, `0`} {
		assertCode(t, r.put(t, one, map[string]string{"If-None-Match": value}), 400, "bad_request")
	}
	// Duplicate header lines are malformed too.
	dup := httptest.NewRequestWithContext(t.Context(), "PUT", "/v1/snapshot", bytes.NewReader(one))
	dup.Host, dup.RemoteAddr = "localhost:8080", "127.0.0.1:4000"
	dup.Header.Set("Authorization", "Bearer "+r.phone.token)
	dup.Header.Set("Content-Type", "application/octet-stream")
	dup.Header.Add("If-Match", `"0"`)
	dup.Header.Add("If-Match", `"0"`)
	recorder = httptest.NewRecorder()
	r.e.handler.ServeHTTP(recorder, dup)
	assertCode(t, recorder, 400, "bad_request")
	// Step 4 comes before step 5: a stale precondition beats a bad envelope; a good one lets the
	// envelope fail with 422.
	bad := r.put(t, []byte("not an envelope"), map[string]string{"If-None-Match": "*"})
	if bad.Code != 422 || bad.Body.String() != `{"error":"invalid_envelope","reason":"envelope.malformed"}` {
		t.Fatalf("bad envelope = %d %s", bad.Code, bad.Body)
	}
	if len(slots(t, r.e)) != 0 {
		t.Fatal("something was stored by a refused PUT")
	}
	// An envelope signed for another installation or by another key.
	other := r.seal(t, 1, nil)
	other[len(other)-1] ^= 1 // flips the last signature byte
	if got := r.put(t, other, map[string]string{"If-None-Match": "*"}); got.Code != 422 ||
		got.Body.String() != `{"error":"invalid_envelope","reason":"signature.invalid"}` {
		t.Fatalf("tampered = %d %s", got.Code, got.Body)
	}
}

func TestSnapshotGetAuthorization(t *testing.T) {
	r := newRig(t)
	r.put(t, r.seal(t, 1, nil), map[string]string{"If-None-Match": "*"})
	assertCode(t, r.get(t, r.phone.token, nil), 403, "forbidden")
	// A pending browser's token gets 403 too.
	pending := newBrowser(t)
	pending.start(t, r.e)
	assertCode(t, r.get(t, pending.token, nil), 403, "forbidden")
	assertCode(t, r.e.do(t, "GET", "/v1/snapshot", "", nil), 401, "unauthorized")
	assertCode(t, r.get(t, strings.Repeat("A", 43), nil), 401, "unknown_device")
	// HEAD is not allowed on the snapshot, and other methods are not either.
	assertCode(t, r.e.do(t, "HEAD", "/v1/snapshot", "", bearer(r.browser.token)), 405, "method_not_allowed")
	assertCode(t, r.e.do(t, "POST", "/v1/snapshot", "", bearer(r.browser.token)), 405, "method_not_allowed")
}

func TestSnapshotAfterResetTheOldTokensAreGone(t *testing.T) {
	r := newRig(t)
	one := r.seal(t, 1, nil)
	if got := r.put(t, one, map[string]string{"If-None-Match": "*"}); got.Code != 200 {
		t.Fatal(got.Code)
	}
	if _, _, err := r.e.store.Reset(t.Context()); err != nil {
		t.Fatal(err)
	}
	assertCode(t, r.put(t, r.seal(t, 2, nil), map[string]string{"If-Match": `"1"`}), 401, "unknown_device")
	assertCode(t, r.get(t, r.browser.token, nil), 401, "unknown_device")
	if len(slots(t, r.e)) != 0 {
		t.Fatalf("slots after reset: %v", slots(t, r.e))
	}
}

func TestConcurrentPutsAreSerialized(t *testing.T) {
	r := newRig(t)
	const writers = 6
	run := func(name string, headers map[string]string, versions func(int) int64) {
		envelopes := make([][]byte, writers)
		for index := range envelopes {
			envelopes[index] = r.seal(t, versions(index), nil)
		}
		codes := make([]int, writers)
		var wg sync.WaitGroup
		for index := range codes {
			wg.Add(1)
			go func() {
				defer wg.Done()
				codes[index] = r.put(t, envelopes[index], headers).Code
			}()
		}
		wg.Wait()
		wins, conflicts := 0, 0
		for _, code := range codes {
			switch code {
			case 200:
				wins++
			case 412:
				conflicts++
			}
		}
		if wins != 1 || conflicts != writers-1 {
			t.Fatalf("%s: statuses %v, want one 200 and the rest 412", name, codes)
		}
	}
	// Six first writes to an empty slot: one wins.
	run("first writes", map[string]string{"If-None-Match": "*"}, func(i int) int64 { return int64(1 + i) })
	stored := slots(t, r.e)["latest"]
	// Six writes against the same stored version, each with a greater version: one wins.
	run("same If-Match", map[string]string{"If-Match": `"` + strconv.FormatInt(stored, 10) + `"`}, func(i int) int64 { return 100 + int64(i) })
	if s := slots(t, r.e); len(s) != 2 || s["latest"] < 100 || s["previous"] != stored {
		t.Fatalf("slots = %v (stored %d)", s, stored)
	}
	if len(r.e.hook.published()) != 2 {
		t.Fatalf("hook = %v", r.e.hook.published())
	}
}

func TestSnapshotLogsCarryNoEnvelopeData(t *testing.T) {
	r := newRig(t)
	one := r.seal(t, 1, nil)
	r.put(t, one, map[string]string{"If-None-Match": "*"})
	r.get(t, r.browser.token, nil)
	line := regexp.MustCompile(`^time=\S+ level=\w+ msg=request method=\w+ route=("[^"]*"|\S+) status=\d+ duration_ms=\d+$`)
	for _, text := range strings.Split(strings.TrimSpace(r.e.logs.String()), "\n") {
		if !line.MatchString(text) {
			t.Errorf("unexpected log line: %s", text)
		}
	}
	if strings.Contains(r.e.logs.String(), strconv.Itoa(len(one))) {
		t.Error("the envelope size is in the log")
	}
}

// TestEnvelopeVectors puts every envelope vector through PUT. The server runs only steps 1 to 5,
// so a case whose code belongs to them is 422 with exactly that reason, and every other case is
// accepted. The store is claimed with the case's own pins: header-wrong-installation and
// header-wrong-phone-key carry a valid envelope and pins that differ from it, and the server's pins
// are its claim, so claiming with the case's pins reproduces the reader's situation.
func TestEnvelopeVectors(t *testing.T) {
	data, err := os.ReadFile("../../spec/vectors/envelope-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Cases []struct {
			Name        string `json:"name"`
			EnvelopeHex string `json:"envelope_hex"`
			EnvelopeOf  string `json:"envelope_of"`
			Reader      struct {
				Pins struct {
					InstallationID string `json:"installation_id"`
					PhoneKey       string `json:"phone_signing_public_key"`
				} `json:"pins"`
			} `json:"reader"`
			Expect struct {
				OK   bool   `json:"ok"`
				Code string `json:"code"`
			} `json:"expect"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	byName := map[string][]byte{}
	for _, c := range vectors.Cases {
		raw := c.EnvelopeHex
		if c.EnvelopeOf != "" {
			byName[c.Name] = byName[c.EnvelopeOf]

			continue
		}
		decoded, err := hex.DecodeString(raw)
		if err != nil {
			t.Fatal(err)
		}
		byName[c.Name] = decoded
	}
	stepsOneToFive := map[string]bool{}
	for _, reason := range httpx.InvalidEnvelopeReasons {
		stepsOneToFive[reason] = true
	}
	tokenRaw := bytes.Repeat([]byte{7}, 32)
	tokenHash := sha256.Sum256(tokenRaw)
	var accepted, refused int
	for _, c := range vectors.Cases {
		e := newEnv(t, "")
		phoneKey, ok := specenc.DecodeB64(c.Reader.Pins.PhoneKey, 65)
		if !ok {
			t.Fatalf("%s: pinned key", c.Name)
		}
		// Test-only setup of a claimed installation with the case's pins.
		db := rawDB(t, e)
		for _, statement := range []struct {
			query string
			args  []any
		}{
			{`UPDATE installation SET state = 'claimed', installation_id = ?, setup_token_sha256 = NULL, claimed_at_ms = 1`, []any{c.Reader.Pins.InstallationID}},
			{`INSERT INTO devices (device_id, kind, label, signing_public_key, recipient_public_key, token_sha256, created_at_ms)
				VALUES ('11111111-2222-4333-8444-5555555555ff', 'phone', 'iPhone', ?, x'02', ?, 1)`, []any{phoneKey, tokenHash[:]}},
		} {
			if _, err := db.ExecContext(t.Context(), statement.query, statement.args...); err != nil {
				t.Fatal(err)
			}
		}
		request := httptest.NewRequestWithContext(t.Context(), "PUT", "/v1/snapshot", bytes.NewReader(byName[c.Name]))
		request.Host, request.RemoteAddr = "localhost:8080", "127.0.0.1:4000"
		request.Header.Set("Authorization", "Bearer "+specenc.EncodeB64(tokenRaw))
		request.Header.Set("Content-Type", "application/octet-stream")
		request.Header.Set("If-None-Match", "*")
		recorder := httptest.NewRecorder()
		e.handler.ServeHTTP(recorder, request)
		if !c.Expect.OK && stepsOneToFive[c.Expect.Code] {
			refused++
			want := `{"error":"invalid_envelope","reason":"` + c.Expect.Code + `"}`
			if recorder.Code != 422 || recorder.Body.String() != want {
				t.Errorf("%s: %d %s, want 422 %s", c.Name, recorder.Code, recorder.Body, want)
			}

			continue
		}
		accepted++
		if recorder.Code != 200 {
			t.Errorf("%s (expect %v %q): %d %s, want 200", c.Name, c.Expect.OK, c.Expect.Code, recorder.Code, recorder.Body)
		}
	}
	t.Logf("%d cases accepted, %d refused with 422", accepted, refused)
	if accepted+refused != len(vectors.Cases) || refused < 40 {
		t.Fatalf("accepted %d, refused %d of %d", accepted, refused, len(vectors.Cases))
	}
}

// TestLargeSnapshotTiming measures a 16 MB PUT and GET, and the latency of auth lookups made while
// they run (the store has one connection). It asserts only generous bounds.
func TestLargeSnapshotTiming(t *testing.T) {
	if testing.Short() {
		t.Skip("large snapshot")
	}
	r := newRig(t)
	content := make([]byte, 16_000_000)
	if _, err := rand.Read(content); err != nil { // incompressible, so the envelope stays about 16 MB
		t.Fatal(err)
	}
	// Valid JSON is not needed: the server reads nothing inside the ciphertext.
	envelope := r.seal(t, 1, content)
	if len(envelope) > httpx.MaxSnapshotBody {
		t.Fatalf("test envelope is %d bytes, over the cap", len(envelope))
	}
	tokenRaw, _ := specenc.DecodeB64(r.phone.token, 32)
	hash := sha256.Sum256(tokenRaw)
	probe := func(stop <-chan struct{}) (worst time.Duration, count int) {
		for {
			select {
			case <-stop:
				return worst, count
			default:
			}
			begin := time.Now()
			if _, err := r.e.store.Authenticate(t.Context(), hash); err != nil {
				return worst, -1
			}
			worst = max(worst, time.Since(begin))
			count++
		}
	}
	measure := func(name string, action func()) {
		stop := make(chan struct{})
		done := make(chan [2]any)
		go func() {
			worst, count := probe(stop)
			done <- [2]any{worst, count}
		}()
		begin := time.Now()
		action()
		elapsed := time.Since(begin)
		close(stop)
		result := <-done
		t.Logf("%s of %d bytes: %v; %d auth lookups meanwhile, slowest %v", name, len(envelope), elapsed, result[1], result[0])
		if elapsed > 30*time.Second {
			t.Errorf("%s took %v", name, elapsed)
		}
	}
	measure("PUT", func() {
		if got := r.put(t, envelope, map[string]string{"If-None-Match": "*"}); got.Code != 200 {
			t.Fatalf("PUT = %d %s", got.Code, got.Body)
		}
	})
	measure("GET", func() {
		if got := r.get(t, r.browser.token, nil); got.Code != 200 || got.Body.Len() != len(envelope) {
			t.Fatalf("GET = %d, %d bytes", got.Code, got.Body.Len())
		}
	})
}

func assertSecurity(t *testing.T, recorder *httptest.ResponseRecorder) {
	t.Helper()
	if recorder.Header().Get("Content-Security-Policy") != httpx.ContentSecurityPolicy || recorder.Header().Get("Cache-Control") != "no-store" ||
		recorder.Header().Get("X-Content-Type-Options") != "nosniff" || recorder.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Errorf("security headers missing: %v", recorder.Header())
	}
}

func TestSlowSnapshotUploadOutlivesServerTimeouts(t *testing.T) {
	r := newRig(t)
	server := httptest.NewUnstartedServer(r.e.handler)
	server.Config.ReadHeaderTimeout = 300 * time.Millisecond
	server.Config.ReadTimeout = 400 * time.Millisecond
	server.Config.WriteTimeout = 400 * time.Millisecond
	server.Start()
	defer server.Close()

	envelope := r.seal(t, 1, bytes.Repeat([]byte("a"), 2048))
	// Drip the envelope over ~1 second, past both the 400ms ReadTimeout and 400ms WriteTimeout.
	chunk := max(1, len(envelope)/8)
	reader := &slowReader{data: envelope, chunk: chunk, pause: 130 * time.Millisecond}
	req, err := http.NewRequestWithContext(t.Context(), "PUT", server.URL+"/v1/snapshot", reader)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = int64(len(envelope))
	req.Header.Set("Authorization", "Bearer "+r.phone.token)
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("If-None-Match", "*")

	start := time.Now()
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatalf("slow snapshot upload failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	answer, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || time.Since(start) < 800*time.Millisecond {
		t.Fatalf("slow snapshot upload = %d %s after %v", resp.StatusCode, answer, time.Since(start))
	}
	if string(answer) != `{"version":1}` {
		t.Fatalf("unexpected answer: %s", answer)
	}
}
