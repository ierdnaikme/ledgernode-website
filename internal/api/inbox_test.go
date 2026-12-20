package api_test

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

func readVector(t *testing.T, name string, into any) {
	t.Helper()
	data, err := os.ReadFile("../../spec/vectors/" + name) //nolint:gosec // fixed test paths
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, into); err != nil {
		t.Fatal(err)
	}
}

type vectorBrowser struct {
	BrowserKey       string `json:"browser_key"`
	DeviceID         string `json:"device_id"`
	SigningPublicKey string `json:"signing_public_key"`
}

// inboxRig is a claimed installation made of the identities in the vectors: the vector installation
// ID, the vector phone with its inbox key, and the vector browsers A, B and C, all active, each
// with a token the test knows.
type inboxRig struct {
	e              *env
	installationID string
	tokens         map[string]string // "phone", "A", "B", "C"
	devices        map[string]string // browser name to device ID
	signers        map[string]*ecdsa.PrivateKey
	phoneInbox     string
}

func newInboxRig(t *testing.T) *inboxRig {
	t.Helper()
	var keys struct {
		Phone struct {
			Signing, Inbox struct {
				PublicKey string `json:"public_key"`
			}
		} `json:"phone"`
		Browsers map[string]struct {
			Signing struct {
				Scalar string `json:"private_scalar_hex"`
			} `json:"signing"`
		} `json:"browsers"`
	}
	readVector(t, "keys.json", &keys)
	var vectors struct {
		Reader struct {
			InstallationID string `json:"installation_id"`
		} `json:"reader"`
		Server struct {
			Registered []vectorBrowser `json:"registered_browsers"`
		} `json:"server"`
	}
	readVector(t, "inbox-v1.json", &vectors)
	e := newEnv(t, "")
	rig := &inboxRig{
		e: e, installationID: vectors.Reader.InstallationID, tokens: map[string]string{}, devices: map[string]string{},
		signers: map[string]*ecdsa.PrivateKey{}, phoneInbox: keys.Phone.Inbox.PublicKey,
	}
	db := rawDB(t, e)
	add := func(name, id, kind string, signing, recipient string) {
		raw := sha256.Sum256([]byte("inbox rig token " + name))
		token := specenc.EncodeB64(raw[:])
		hash := sha256.Sum256(raw[:])
		signingKey, _ := specenc.DecodeB64(signing, 65)
		recipientKey, _ := specenc.DecodeB64(recipient, 65)
		if _, err := db.ExecContext(t.Context(), `INSERT INTO devices (device_id, kind, label, signing_public_key,
			recipient_public_key, token_sha256, created_at_ms) VALUES (?, ?, 'l', ?, ?, ?, 1)`,
			id, kind, signingKey, recipientKey, hash[:], 1); err != nil {
			t.Fatal(err)
		}
		rig.tokens[name] = token
		rig.devices[name] = id
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE installation SET state = 'claimed', installation_id = ?,
		setup_token_sha256 = NULL, claimed_at_ms = 1`, rig.installationID); err != nil {
		t.Fatal(err)
	}
	add("phone", "99999999-8888-4777-8666-5555555555ee", "phone", keys.Phone.Signing.PublicKey, keys.Phone.Inbox.PublicKey)
	for _, b := range vectors.Server.Registered {
		add(b.BrowserKey, b.DeviceID, "browser", b.SigningPublicKey, b.SigningPublicKey)
		scalar, _ := hex.DecodeString(keys.Browsers[b.BrowserKey].Signing.Scalar)
		signer, err := ecdsaFromScalar(scalar)
		if err != nil {
			t.Fatal(err)
		}
		rig.signers[b.BrowserKey] = signer
	}

	return rig
}

// request sends one request with the given bearer token ("" for none) and checks the headers every
// response must carry.
func (r *inboxRig) request(t *testing.T, method, path, token string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	} else {
		reader = bytes.NewReader(nil)
	}
	request := httptest.NewRequestWithContext(t.Context(), method, path, reader)
	if body == nil {
		request = httptest.NewRequestWithContext(t.Context(), method, path, nil)
	}
	request.Host = "localhost:8080"
	request.RemoteAddr = freshRemote()
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/octet-stream")
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	recorder := httptest.NewRecorder()
	r.e.handler.ServeHTTP(recorder, request)
	if recorder.Header().Get("Content-Security-Policy") != httpx.ContentSecurityPolicy || recorder.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("%s %s: %d lacks the CSP or no-store: %v", method, path, recorder.Code, recorder.Header())
	}

	return recorder
}

func (r *inboxRig) post(t *testing.T, browser string, item []byte) *httptest.ResponseRecorder {
	t.Helper()

	return r.request(t, "POST", "/v1/inbox", r.tokens[browser], item, nil)
}

func (r *inboxRig) clear(t *testing.T) {
	t.Helper()
	if _, err := rawDB(t, r.e).ExecContext(t.Context(), `DELETE FROM inbox_items`); err != nil {
		t.Fatal(err)
	}
}

// seal makes a validly signed item of browser name with a fresh ID, sealed to the vector phone.
func (r *inboxRig) seal(t *testing.T, browser string, n int, proposal string) []byte {
	t.Helper()
	pub, _ := specenc.DecodeB64(r.phoneInbox, 65)
	item, err := inboxenv.Seal(inboxenv.SealInput{
		InstallationID: r.installationID, ItemID: fmt.Sprintf("00000000-0000-4000-8000-%012d", n), BrowserDeviceID: r.devices[browser],
		CreatedAtMs: 1790000000000, PhoneInboxPublicKey: pub, Proposal: []byte(proposal),
	}, r.signers[browser])
	if err != nil {
		t.Fatal(err)
	}

	return item
}

func invalidItem(reason string) string { return `{"error":"invalid_item","reason":"` + reason + `"}` }

// Every case of inbox-v1.json through the real handler: the valid ones are stored, the ones the
// server catches give 422 with the exact reason, the ones it cannot see give 200.
func TestPostInboxVectors(t *testing.T) {
	var f struct {
		Cases []struct {
			Name     string `json:"name"`
			ItemHex  string `json:"item_hex"`
			PostedBy string `json:"posted_by"`
			Expect   struct {
				OK     bool `json:"ok"`
				Header *struct {
					ItemID string `json:"item_id"`
				} `json:"header"`
			} `json:"expect"`
			Server struct {
				Catches bool   `json:"catches"`
				Code    string `json:"code"`
			} `json:"server"`
		} `json:"cases"`
	}
	readVector(t, "inbox-v1.json", &f)
	r := newInboxRig(t)
	caught, accepted := 0, 0
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			defer r.clear(t)
			item, err := hex.DecodeString(c.ItemHex)
			if err != nil {
				t.Fatal(err)
			}
			got := r.post(t, c.PostedBy, item)
			if c.Server.Catches {
				caught++
				if got.Code != 422 || got.Body.String() != invalidItem(c.Server.Code) {
					t.Fatalf("got %d %s, want 422 %s", got.Code, got.Body, c.Server.Code)
				}

				return
			}
			accepted++
			if got.Code != 200 || !strings.HasPrefix(got.Body.String(), `{"item_id":"`) || !strings.Contains(got.Body.String(), `,"received_at_ms":`) {
				t.Fatalf("got %d %s, want 200", got.Code, got.Body)
			}
			if c.Expect.OK && !strings.HasPrefix(got.Body.String(), `{"item_id":"`+c.Expect.Header.ItemID+`","received_at_ms":`) {
				t.Errorf("body %s names another item", got.Body)
			}
			// The phone fetches the very bytes that were posted.
			all := r.request(t, "GET", "/v1/inbox", r.tokens["phone"], nil, nil)
			var list struct {
				Items []struct {
					Item string `json:"item"`
				} `json:"items"`
			}
			if err := json.Unmarshal(all.Body.Bytes(), &list); err != nil || len(list.Items) != 1 || list.Items[0].Item != specenc.EncodeB64(item) {
				t.Fatalf("GET /v1/inbox = %d %s", all.Code, all.Body)
			}
		})
	}
	if caught < 40 || accepted < 10 {
		t.Errorf("%d cases caught, %d accepted", caught, accepted)
	}
}

func TestPostInboxChecksInOrder(t *testing.T) {
	r := newInboxRig(t)
	item := r.seal(t, "A", 1, `{"v":1}`)
	assertCode(t, r.request(t, "POST", "/v1/inbox", "", item, nil), 401, "unauthorized")
	assertCode(t, r.request(t, "POST", "/v1/inbox", r.tokens["phone"], item, nil), 403, "forbidden")
	assertCode(t, r.request(t, "POST", "/v1/inbox", r.tokens["A"], item, map[string]string{"Content-Type": "application/json"}), 415, "unsupported_media_type")
	assertCode(t, r.request(t, "POST", "/v1/inbox", r.tokens["A"], bytes.Repeat([]byte{1}, httpx.MaxInboxBody+1), nil), 413, "payload_too_large")
	if got := r.request(t, "POST", "/v1/inbox", r.tokens["A"], []byte("junk"), nil); got.Code != 422 || got.Body.String() != invalidItem("item.malformed") {
		t.Errorf("junk: %d %s", got.Code, got.Body)
	}
	// Nothing was stored by the refusals, and the right item is stored.
	if got := r.post(t, "A", item); got.Code != 200 {
		t.Fatalf("post = %d %s", got.Code, got.Body)
	}
	// A browser posting another browser's item: the header must name the authenticated device.
	got := r.post(t, "B", item)
	if got.Code != 422 || got.Body.String() != invalidItem("header.unknown_browser") {
		t.Errorf("B posting A's item: %d %s", got.Code, got.Body)
	}
}

func TestPostInboxIsIdempotentAndConflictsAndFills(t *testing.T) {
	r := newInboxRig(t)
	first := r.seal(t, "A", 1, `{"v":1}`)
	a := r.post(t, "A", first)
	if a.Code != 200 {
		t.Fatalf("post = %d %s", a.Code, a.Body)
	}
	if again := r.post(t, "A", first); again.Code != 200 || again.Body.String() != a.Body.String() {
		t.Errorf("repost: %d %s, want %s", again.Code, again.Body, a.Body)
	}
	// The same item ID with other bytes (a new seal is never byte-identical).
	assertCode(t, r.post(t, "A", r.seal(t, "A", 1, `{"v":1}`)), 409, "item_conflict")
	for n := 2; n <= store.MaxItemsPerBrowser; n++ {
		if got := r.post(t, "A", r.seal(t, "A", n, `{"v":1}`)); got.Code != 200 {
			t.Fatalf("item %d: %d %s", n, got.Code, got.Body)
		}
	}
	assertCode(t, r.post(t, "A", r.seal(t, "A", 1000, `{"v":1}`)), 409, "inbox_full")
	// At the cap, an identical repost is still 200 and a changed one still item_conflict.
	if again := r.post(t, "A", first); again.Code != 200 || again.Body.String() != a.Body.String() {
		t.Errorf("repost at the cap: %d %s", again.Code, again.Body)
	}
	assertCode(t, r.post(t, "A", r.seal(t, "A", 1, `{"v":1}`)), 409, "item_conflict")
	// The per-browser cap equals the total, so another browser is refused too (the vector browsers
	// are A, B and C).
	assertCode(t, r.post(t, "B", r.seal(t, "B", 2000, `{"v":1}`)), 409, "inbox_full")
	// An acknowledgement makes room.
	if got := r.request(t, "POST", "/v1/inbox/"+fmt.Sprintf("00000000-0000-4000-8000-%012d", 5)+"/ack", r.tokens["phone"], nil, nil); got.Code != 204 {
		t.Fatalf("ack = %d", got.Code)
	}
	if got := r.post(t, "A", r.seal(t, "A", 1000, `{"v":1}`)); got.Code != 200 {
		t.Errorf("after an ack: %d %s", got.Code, got.Body)
	}
}

func TestTotalCapAcrossBrowsers(t *testing.T) {
	r := newInboxRig(t)
	n := 0
	for name, count := range map[string]int{"A": 100, "B": 100, "C": store.MaxItemsTotal - 200} {
		for range count {
			n++
			if got := r.post(t, name, r.seal(t, name, n, `{"v":1}`)); got.Code != 200 {
				t.Fatalf("item %d: %d %s", n, got.Code, got.Body)
			}
		}
	}
	// Each browser is under its own cap of 256, but the total is reached.
	assertCode(t, r.post(t, "A", r.seal(t, "A", 9999, `{"v":1}`)), 409, "inbox_full")
}

func itemsOf(t *testing.T, recorder *httptest.ResponseRecorder) []map[string]any {
	t.Helper()
	var out struct {
		Items []map[string]any `json:"items"`
	}
	if recorder.Code != 200 || json.Unmarshal(recorder.Body.Bytes(), &out) != nil {
		t.Fatalf("list = %d %s", recorder.Code, recorder.Body)
	}

	return out.Items
}

func TestMineWithdrawAndPhoneRoutes(t *testing.T) {
	r := newInboxRig(t)
	id := func(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }
	for _, p := range []struct {
		browser string
		n       int
	}{{"A", 1}, {"B", 2}, {"A", 3}} {
		if got := r.post(t, p.browser, r.seal(t, p.browser, p.n, `{"v":1}`)); got.Code != 200 {
			t.Fatal(got.Body)
		}
	}
	// mine: only one's own, oldest first, without bytes, in the order api.md lists the members.
	mine := r.request(t, "GET", "/v1/inbox/mine", r.tokens["A"], nil, nil)
	if !strings.HasPrefix(mine.Body.String(), `{"items":[{"item_id":"`+id(1)+`","received_at_ms":`) || !strings.Contains(mine.Body.String(), id(3)) ||
		strings.Contains(mine.Body.String(), id(2)) || strings.Contains(mine.Body.String(), `"item":`) {
		t.Errorf("mine of A: %s", mine.Body)
	}
	if got := itemsOf(t, r.request(t, "GET", "/v1/inbox/mine", r.tokens["B"], nil, nil)); len(got) != 1 || got[0]["item_id"] != id(2) {
		t.Errorf("mine of B: %v", got)
	}
	if got := itemsOf(t, r.request(t, "GET", "/v1/inbox/mine", r.tokens["C"], nil, nil)); got == nil || len(got) != 0 {
		t.Errorf("mine of C: %#v", got)
	}
	assertCode(t, r.request(t, "GET", "/v1/inbox/mine", r.tokens["phone"], nil, nil), 403, "forbidden")
	assertCode(t, r.request(t, "GET", "/v1/inbox/mine", "", nil, nil), 401, "unauthorized")

	// The phone's list: every item, oldest first, with the item as base64url.
	all := r.request(t, "GET", "/v1/inbox", r.tokens["phone"], nil, nil)
	list := itemsOf(t, all)
	if len(list) != 3 || list[0]["item_id"] != id(1) || list[1]["item_id"] != id(2) || list[2]["item_id"] != id(3) {
		t.Fatalf("GET /v1/inbox: %s", all.Body)
	}
	if !strings.HasPrefix(all.Body.String(), `{"items":[{"item":"`) {
		t.Errorf("member order: %.60s", all.Body)
	}
	if raw, ok := specenc.DecodeB64(list[0]["item"].(string), len(mustDecode(t, list[0]["item"].(string)))); !ok || len(raw) < 100 {
		t.Errorf("item is not canonical base64url")
	}
	assertCode(t, r.request(t, "GET", "/v1/inbox", r.tokens["A"], nil, nil), 403, "forbidden")

	// Withdrawing: another browser's item and an unknown one are 404, one's own is 204 once.
	assertCode(t, r.request(t, "DELETE", "/v1/inbox/"+id(2), r.tokens["A"], nil, nil), 404, "not_found")
	assertCode(t, r.request(t, "DELETE", "/v1/inbox/"+id(99), r.tokens["A"], nil, nil), 404, "not_found")
	assertCode(t, r.request(t, "DELETE", "/v1/inbox/not-a-uuid", r.tokens["A"], nil, nil), 404, "not_found")
	assertCode(t, r.request(t, "DELETE", "/v1/inbox/"+id(1), r.tokens["phone"], nil, nil), 403, "forbidden")
	if got := r.request(t, "DELETE", "/v1/inbox/"+id(1), r.tokens["A"], nil, nil); got.Code != 204 || got.Body.Len() != 0 {
		t.Errorf("withdraw = %d %q", got.Code, got.Body)
	}
	assertCode(t, r.request(t, "DELETE", "/v1/inbox/"+id(1), r.tokens["A"], nil, nil), 404, "not_found")

	// Acknowledging: twice is 204 both times, an unknown ID is 204, a malformed one is 404, and a
	// browser token is 403.
	assertCode(t, r.request(t, "POST", "/v1/inbox/"+id(2)+"/ack", r.tokens["B"], nil, nil), 403, "forbidden")
	for range 2 {
		if got := r.request(t, "POST", "/v1/inbox/"+id(2)+"/ack", r.tokens["phone"], nil, nil); got.Code != 204 || got.Body.Len() != 0 {
			t.Errorf("ack = %d %q", got.Code, got.Body)
		}
	}
	if got := r.request(t, "POST", "/v1/inbox/"+id(77)+"/ack", r.tokens["phone"], nil, nil); got.Code != 204 {
		t.Errorf("ack of an unknown item = %d", got.Code)
	}
	assertCode(t, r.request(t, "POST", "/v1/inbox/zzz/ack", r.tokens["phone"], nil, nil), 404, "not_found")
	// A body on a no-body route is 400.
	assertCode(t, r.request(t, "POST", "/v1/inbox/"+id(3)+"/ack", r.tokens["phone"], []byte("x"), nil), 400, "bad_request")
	if got := itemsOf(t, r.request(t, "GET", "/v1/inbox", r.tokens["phone"], nil, nil)); len(got) != 1 || got[0]["item_id"] != id(3) {
		t.Errorf("left: %v", got)
	}
}

func mustDecode(t *testing.T, text string) []byte {
	t.Helper()
	raw, err := bytesFromB64(text)
	if err != nil {
		t.Fatal(err)
	}

	return raw
}

func TestInboxMethodAndPathHandling(t *testing.T) {
	r := newInboxRig(t)
	const id = "00000000-0000-4000-8000-000000000001"
	for _, c := range []struct {
		method, path, token, allow string
		status                     int
	}{
		{"DELETE", "/v1/inbox/mine", "A", "GET", 405},
		{"POST", "/v1/inbox/mine", "A", "GET", 405},
		{"HEAD", "/v1/inbox/mine", "A", "GET", 405},
		{"HEAD", "/v1/inbox", "phone", "GET, POST", 405},
		{"PUT", "/v1/inbox", "phone", "GET, POST", 405},
		{"DELETE", "/v1/inbox", "A", "GET, POST", 405},
		{"GET", "/v1/inbox/" + id, "A", "DELETE", 405},
		{"HEAD", "/v1/inbox/" + id, "A", "DELETE", 405},
		{"GET", "/v1/inbox/" + id + "/ack", "phone", "POST", 405},
		{"PUT", "/v1/inbox/" + id + "/ack", "phone", "POST", 405},
		{"GET", "/v1/inbox/xyz", "A", "", 404},
		{"PUT", "/v1/inbox/xyz/ack", "phone", "", 404},
		{"GET", "/v1/inbox/" + id + "/other", "phone", "", 404},
		{"GET", "/v1/inbox/", "phone", "", 404},
	} {
		got := r.request(t, c.method, c.path, r.tokens[c.token], nil, nil)
		code := "method_not_allowed"
		if c.status == 404 {
			code = "not_found"
		}
		if got.Code != c.status || got.Header().Get("Allow") != c.allow || (c.method != "HEAD" && got.Body.String() != errorBody(code)) {
			t.Errorf("%s %s: %d Allow %q body %q; want %d %q", c.method, c.path, got.Code, got.Header().Get("Allow"), got.Body, c.status, c.allow)
		}
	}
}

func TestRevokingAndWipingDeleteItems(t *testing.T) {
	r := newInboxRig(t)
	for n, name := range []string{"A", "A", "B", "C"} {
		if got := r.post(t, name, r.seal(t, name, n+1, `{"v":1}`)); got.Code != 200 {
			t.Fatal(got.Body)
		}
	}
	count := func() int { return len(itemsOf(t, r.request(t, "GET", "/v1/inbox", r.tokens["phone"], nil, nil))) }
	// The phone revokes A.
	if got := r.request(t, "DELETE", "/v1/devices/"+r.devices["A"], r.tokens["phone"], nil, nil); got.Code != 204 {
		t.Fatalf("revoke = %d", got.Code)
	}
	if count() != 2 {
		t.Errorf("%d items after revoking A, want 2", count())
	}
	assertCode(t, r.post(t, "A", r.seal(t, "A", 50, `{"v":1}`)), 401, "device_revoked")
	// B revokes itself.
	if got := r.request(t, "DELETE", "/v1/devices/self", r.tokens["B"], nil, nil); got.Code != 204 {
		t.Fatalf("revoke self = %d", got.Code)
	}
	if count() != 1 {
		t.Errorf("%d items after B left, want 1", count())
	}
	// The wipe deletes the rest.
	if got := r.request(t, "POST", "/v1/wipe", r.tokens["phone"], nil, nil); got.Code != 204 {
		t.Fatalf("wipe = %d", got.Code)
	}
	var rows int
	if err := rawDB(t, r.e).QueryRowContext(t.Context(), `SELECT COUNT(*) FROM inbox_items`).Scan(&rows); err != nil || rows != 0 {
		t.Errorf("%d items after the wipe, %v", rows, err)
	}
	assertCode(t, r.post(t, "C", r.seal(t, "C", 60, `{"v":1}`)), 401, "unknown_device")
}

// No log line holds the item, a token or a body.
func TestPostInboxLogsNoItemOrToken(t *testing.T) {
	r := newInboxRig(t)
	item := r.seal(t, "A", 1, `{"kind":"secret-proposal-text"}`)
	r.post(t, "A", item)
	r.post(t, "A", []byte("junk-body-"+strings.Repeat("x", 40)))
	r.request(t, "GET", "/v1/inbox", r.tokens["phone"], nil, nil)
	r.request(t, "DELETE", "/v1/inbox/00000000-0000-4000-8000-000000000001", r.tokens["A"], nil, nil)
	logs := r.e.logs.String()
	if !strings.Contains(logs, `route="POST /v1/inbox"`) {
		t.Fatalf("no request was logged: %q", logs)
	}
	secrets := []string{"junk-body", "secret-proposal-text", specenc.EncodeB64(item), hex.EncodeToString(item), "00000000-0000-4000-8000-000000000001"}
	for _, token := range r.tokens {
		raw, _ := specenc.DecodeB64(token, 32)
		hash := sha256.Sum256(raw)
		secrets = append(secrets, token, specenc.EncodeB64(hash[:]), hex.EncodeToString(hash[:]))
	}
	for _, secret := range secrets {
		if strings.Contains(logs, secret) {
			t.Errorf("a log line holds %.30q", secret)
		}
	}
}

func TestInboxItemsNeedAClaimedInstallation(t *testing.T) {
	r := newInboxRig(t)
	item := r.seal(t, "A", 1, `{"v":1}`)
	if _, _, err := r.e.store.Reset(t.Context()); err != nil {
		t.Fatal(err)
	}
	// After a reset every token is unknown.
	assertCode(t, r.post(t, "A", item), 401, "unknown_device")
}

func ecdsaFromScalar(scalar []byte) (*ecdsa.PrivateKey, error) {
	return ecdsa.ParseRawPrivateKey(elliptic.P256(), scalar)
}

func bytesFromB64(text string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(text)
}
