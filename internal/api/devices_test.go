package api_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

type deviceJSON struct {
	DeviceID     string `json:"device_id"`
	Label        string `json:"label"`
	Recipient    string `json:"recipient_public_key"`
	Signing      string `json:"signing_public_key"`
	CreatedAtMS  int64  `json:"created_at_ms"`
	LastSeenAtMS *int64 `json:"last_seen_at_ms"`
	RevokedAtMS  *int64 `json:"revoked_at_ms"`
}

func listDevicesOf(t *testing.T, r *rig) (devices []deviceJSON, raw string) {
	t.Helper()
	got := r.e.do(t, "GET", "/v1/devices", "", bearer(r.phone.token))
	if got.Code != 200 {
		t.Fatalf("GET /v1/devices = %d %s", got.Code, got.Body)
	}
	if err := json.Unmarshal(got.Body.Bytes(), &devices); err != nil {
		t.Fatal(err)
	}

	return devices, got.Body.String()
}

func TestDeviceList(t *testing.T) {
	r := newRig(t)
	if got := r.e.do(t, "GET", "/v1/devices", "", bearer(r.phone.token)); got.Code != 200 || got.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("list = %d %v", got.Code, got.Header())
	}
	second := pairSecond(t, r)
	// The first browser has authenticated, the second has not.
	assertCode(t, r.get(t, r.browser.token, nil), 404, "no_snapshot")
	devices, raw := listDevicesOf(t, r)
	if len(devices) != 2 || devices[0].DeviceID != r.browser.deviceID || devices[1].DeviceID != second.deviceID {
		t.Fatalf("devices = %+v", devices)
	}
	first := devices[0]
	if first.Label != "Safari on Mac" || first.Recipient != r.browser.recipient || first.Signing != r.browser.signing ||
		first.CreatedAtMS == 0 || first.RevokedAtMS != nil {
		t.Errorf("first = %+v", first)
	}
	if first.LastSeenAtMS == nil || devices[1].LastSeenAtMS != nil {
		t.Errorf("last_seen: first %v, second %v", first.LastSeenAtMS, devices[1].LastSeenAtMS)
	}
	if !strings.HasPrefix(raw, `[{"device_id":"`+r.browser.deviceID+`","label":"Safari on Mac","recipient_public_key":"`) ||
		!strings.Contains(raw, `"last_seen_at_ms":null,"revoked_at_ms":null}]`) {
		t.Errorf("member order or null: %s", raw)
	}
	// The phone is not listed, and last_seen_at_ms moves at most once a minute.
	for _, device := range devices {
		if device.DeviceID == r.phone.payload.PhoneDeviceID {
			t.Error("the phone is in the list")
		}
	}
	seen := *first.LastSeenAtMS
	r.get(t, r.browser.token, nil)
	if again, _ := listDevicesOf(t, r); *again[0].LastSeenAtMS != seen {
		t.Errorf("last_seen_at_ms moved within a minute: %d to %d", seen, *again[0].LastSeenAtMS)
	}
	// Browser tokens cannot list.
	assertCode(t, r.e.do(t, "GET", "/v1/devices", "", bearer(r.browser.token)), 403, "forbidden")
}

func TestRevokeByPhone(t *testing.T) {
	r := newRig(t)
	second := pairSecond(t, r)
	server := r.liveServer(t)
	stream := openStream(t, server, second.token)
	kept := openStream(t, server, r.browser.token)

	if got := r.e.do(t, "DELETE", "/v1/devices/"+second.deviceID, "", bearer(r.phone.token)); got.Code != 204 || got.Body.Len() != 0 {
		t.Fatalf("revoke = %d %s", got.Code, got.Body)
	}
	if frame := stream.next(t, time.Second); frame != "event: device.revoked\ndata: {}\n\n" {
		t.Fatalf("frame = %q", frame)
	}
	stream.expectClosed(t)
	kept.expectOpen(t)

	devices, _ := listDevicesOf(t, r)
	if len(devices) != 2 || devices[1].RevokedAtMS == nil || devices[0].RevokedAtMS != nil {
		t.Fatalf("list after revoke: %+v", devices)
	}
	revokedAt := *devices[1].RevokedAtMS
	// Idempotent: the same answer, and the timestamp does not move.
	time.Sleep(5 * time.Millisecond)
	if got := r.e.do(t, "DELETE", "/v1/devices/"+second.deviceID, "", bearer(r.phone.token)); got.Code != 204 {
		t.Fatalf("second revoke = %d", got.Code)
	}
	if again, _ := listDevicesOf(t, r); *again[1].RevokedAtMS != revokedAt {
		t.Error("a second revoke moved revoked_at_ms")
	}
	assertCode(t, r.e.do(t, "GET", "/v1/snapshot", "", bearer(second.token)), 401, "device_revoked")

	// The phone cannot revoke itself; unknown and malformed IDs; wrong kinds.
	assertCode(t, r.e.do(t, "DELETE", "/v1/devices/"+r.phone.payload.PhoneDeviceID, "", bearer(r.phone.token)), 403, "forbidden")
	assertCode(t, r.e.do(t, "DELETE", "/v1/devices/123e4567-e89b-42d3-a456-426614174000", "", bearer(r.phone.token)), 404, "not_found")
	assertCode(t, r.e.do(t, "DELETE", "/v1/devices/nope", "", bearer(r.phone.token)), 404, "not_found")
	assertCode(t, r.e.do(t, "DELETE", "/v1/devices/"+r.browser.deviceID, "", bearer(r.browser.token)), 403, "forbidden")
	if devices, _ := listDevicesOf(t, r); devices[0].RevokedAtMS != nil {
		t.Fatal("a refused revoke changed a device")
	}
}

func TestRevokeSelf(t *testing.T) {
	r := newRig(t)
	pending := newBrowser(t)
	pending.start(t, r.e)
	// A pending token and the phone get 403 on self (decided item 20).
	assertCode(t, r.e.do(t, "DELETE", "/v1/devices/self", "", bearer(pending.token)), 403, "forbidden")
	assertCode(t, r.e.do(t, "DELETE", "/v1/devices/self", "", bearer(r.phone.token)), 403, "forbidden")
	assertCode(t, r.e.do(t, "DELETE", "/v1/devices/self", "", nil), 401, "unauthorized")

	server := r.liveServer(t)
	stream := openStream(t, server, r.browser.token)
	other := pairSecond(t, r)
	otherStream := openStream(t, server, other.token)
	if got := r.e.do(t, "DELETE", "/v1/devices/self", "", bearer(r.browser.token)); got.Code != 204 || got.Body.Len() != 0 {
		t.Fatalf("self revoke = %d %s", got.Code, got.Body)
	}
	if frame := stream.next(t, time.Second); frame != "event: device.revoked\ndata: {}\n\n" {
		t.Fatalf("frame = %q", frame)
	}
	stream.expectClosed(t)
	otherStream.expectOpen(t)
	assertCode(t, r.e.do(t, "GET", "/v1/snapshot", "", bearer(r.browser.token)), 401, "device_revoked")
	// Self is not an id: it must not be read as a malformed one, and the {id} route still works.
	assertCode(t, r.e.do(t, "GET", "/v1/devices/self", "", bearer(r.phone.token)), 405, "method_not_allowed")
	if got := r.e.do(t, "DELETE", "/v1/devices/"+other.deviceID, "", bearer(r.phone.token)); got.Code != 204 {
		t.Fatalf("revoke by id after self = %d", got.Code)
	}
}

// TestEveryTokenRouteAnswersRevokedAndUnknown drives the registered route table itself, so a route
// added later cannot escape: a revoked browser's token is 401 device_revoked and an unknown token is
// 401 unknown_device on every route that takes a token.
func TestEveryTokenRouteAnswersRevokedAndUnknown(t *testing.T) {
	r := newRig(t)
	owner := newBrowser(t)
	owner.start(t, r.e)
	owner.complete(t, r.e, r.phone)
	if got := r.e.do(t, "DELETE", "/v1/devices/"+owner.deviceID, "", bearer(r.phone.token)); got.Code != 204 {
		t.Fatalf("revoke = %d", got.Code)
	}
	unknown := strings.Repeat("A", 43)
	checked := 0
	for _, route := range r.e.routes {
		if route.Auth == 0 {
			continue
		}
		method, pattern, _ := strings.Cut(route.Pattern, " ")
		path := pattern
		switch route.ID {
		case httpx.IDPairing:
			path = strings.ReplaceAll(pattern, "{id}", owner.pairingID) // a session the revoked browser owned
		case httpx.IDDevice:
			path = strings.ReplaceAll(pattern, "{id}", r.browser.deviceID)
		case httpx.IDItem:
			path = strings.ReplaceAll(pattern, "{id}", "00000000-0000-4000-8000-000000000001")
		}
		for token, want := range map[string]string{owner.token: "device_revoked", unknown: "unknown_device"} {
			got := r.e.do(t, method, path, "", map[string]string{"Authorization": "Bearer " + token, "X-Remote": freshRemote()})
			if got.Code != 401 || got.Body.String() != errorBody(want) {
				t.Errorf("%s with %s token: %d %s", route.Pattern, want, got.Code, got.Body)
			}
		}
		checked++
	}
	// The table must really contain the token routes of the spec.
	if checked < 10 {
		t.Fatalf("only %d token routes were checked", checked)
	}
	seen := map[string]bool{}
	for _, route := range r.e.routes {
		seen[route.Pattern] = true
	}
	for _, want := range []string{
		"PUT /v1/snapshot", "GET /v1/snapshot", "GET /v1/events", "GET /v1/devices", "DELETE /v1/devices/{id}",
		"DELETE /v1/devices/self", "POST /v1/wipe", "GET /v1/pair/{id}/status", "POST /v1/pair/{id}/complete", "DELETE /v1/pair/{id}",
	} {
		if !seen[want] {
			t.Errorf("route %s is not registered", want)
		}
	}
}

func TestWipe(t *testing.T) {
	r := newRig(t)
	second := pairSecond(t, r)
	r.put(t, r.seal(t, 1, nil), map[string]string{"If-None-Match": "*"})
	waiting := newBrowser(t)
	waiting.start(t, r.e)
	server := r.liveServer(t)
	streams := []*sse{openStream(t, server, r.browser.token), openStream(t, server, second.token)}
	oldSetup := r.e.setup

	// Wrong callers and a body are refused first.
	assertCode(t, r.e.do(t, "POST", "/v1/wipe", "", bearer(r.browser.token)), 403, "forbidden")
	assertCode(t, r.e.do(t, "POST", "/v1/wipe", "", bearer(waiting.token)), 403, "forbidden")
	assertCode(t, r.e.do(t, "POST", "/v1/wipe", "{}", map[string]string{"Authorization": "Bearer " + r.phone.token, "Content-Type": "application/json"}), 400, "bad_request")
	if got := r.e.status(t); got != "claimed" {
		t.Fatalf("refused wipes changed the state to %s", got)
	}

	if got := r.e.do(t, "POST", "/v1/wipe", "", bearer(r.phone.token)); got.Code != 204 || got.Body.Len() != 0 {
		t.Fatalf("wipe = %d %s", got.Code, got.Body)
	}
	for _, stream := range streams {
		if frame := stream.next(t, time.Second); frame != "event: installation.wiped\ndata: {}\n\n" {
			t.Fatalf("frame = %q", frame)
		}
		stream.expectClosed(t)
	}
	printed := r.e.printedTokens()
	if len(printed) != 1 {
		t.Fatalf("setup tokens printed: %d", len(printed))
	}
	if _, ok := specenc.DecodeB64(printed[0], 32); !ok {
		t.Fatalf("printed token %q", printed[0])
	}
	// Every earlier token is gone; the status is unclaimed; nothing is left in the database.
	for name, token := range map[string]string{"phone": r.phone.token, "browser": r.browser.token, "second": second.token, "pending": waiting.token} {
		assertCode(t, r.e.do(t, "GET", "/v1/devices", "", bearer(token)), 401, "unknown_device")
		_ = name
	}
	if got := r.e.status(t); got != "unclaimed" {
		t.Fatalf("status = %s", got)
	}
	if len(slots(t, r.e)) != 0 || browserCount(t, r.e) != 0 {
		t.Fatal("rows survived the wipe")
	}
	// The old setup token no longer claims; the printed one does.
	assertCode(t, r.e.do(t, "POST", "/v1/claim", claimBody(oldSetup), map[string]string{"X-Remote": freshRemote()}), 401, "bad_setup_token")
	r.e.setup = printed[0]
	again := claimPhone(t, r.e)
	if again.payload.InstallationID == r.phone.payload.InstallationID {
		t.Error("the installation ID survived the wipe")
	}
	// The waiting session is gone: a browser of the new installation sees 404 for its ID.
	fresh := newBrowser(t)
	fresh.start(t, r.e)
	assertCode(t, r.e.do(t, "GET", "/v1/pair/"+waiting.pairingID+"/status", "", bearer(fresh.token)), 404, "pairing_expired")
	assertCode(t, waiting.complete(t, r.e, again), 404, "pairing_expired")
}

func (e *env) status(t *testing.T) string {
	t.Helper()
	got := e.do(t, "GET", "/v1/status", "", map[string]string{"X-Remote": freshRemote()})
	var parsed struct{ State string }
	if err := json.Unmarshal(got.Body.Bytes(), &parsed); err != nil || got.Code != http.StatusOK {
		t.Fatalf("status = %d %s", got.Code, got.Body)
	}

	return parsed.State
}
