package httpx_test

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

const (
	validPairingID = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
	validDeviceID  = "123e4567-e89b-42d3-a456-426614174000"
)

// tokens maps a test token to what the fake store says about it.
type tokens struct {
	mutex   sync.Mutex
	known   map[[sha256.Size]byte]httpx.Principal
	revoked map[[sha256.Size]byte]httpx.Principal
	failing map[[sha256.Size]byte]bool
}

func newTokens() *tokens {
	return &tokens{
		known:   map[[sha256.Size]byte]httpx.Principal{},
		revoked: map[[sha256.Size]byte]httpx.Principal{},
		failing: map[[sha256.Size]byte]bool{},
	}
}

func (s *tokens) Authenticate(_ context.Context, hash [sha256.Size]byte) (httpx.Principal, error) {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	if s.failing[hash] {
		return httpx.Principal{}, io.ErrUnexpectedEOF
	}
	if _, ok := s.revoked[hash]; ok {
		return httpx.Principal{}, httpx.ErrDeviceRevoked
	}
	if principal, ok := s.known[hash]; ok {
		return principal, nil
	}

	return httpx.Principal{}, httpx.ErrUnknownToken
}

// token makes a fresh 43-character token and registers it.
func (s *tokens) token(t *testing.T, table string, principal httpx.Principal) string {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(raw)
	switch table {
	case "known":
		s.known[hash] = principal
	case "revoked":
		s.revoked[hash] = principal
	case "failing":
		s.failing[hash] = true
	}

	return specenc.EncodeB64(raw)
}

type testServer struct {
	handler http.Handler
	logs    *bytes.Buffer
	clock   *time.Time
	phone   string
	browser string
	pending string
	revoked string
	broken  string
}

func ok(writer http.ResponseWriter, _ *http.Request) {
	httpx.WriteJSON(writer, http.StatusOK, []byte(`{"ok":true}`))
}

func noContent(writer http.ResponseWriter, _ *http.Request) { writer.WriteHeader(http.StatusNoContent) }

// echoBody reads the capped body through ReadBody and answers its length.
func echoBody(writer http.ResponseWriter, request *http.Request) {
	data, apiErr := httpx.ReadBody(request)
	if apiErr != nil {
		httpx.WriteError(writer, apiErr)

		return
	}
	httpx.WriteJSON(writer, http.StatusOK, []byte(`{"read":`+itoa(len(data))+`}`))
}

func itoa(n int) string {
	data, _ := json.Marshal(n)

	return string(data)
}

func claim(writer http.ResponseWriter, request *http.Request) {
	data, apiErr := httpx.ReadBody(request)
	if apiErr != nil {
		httpx.WriteError(writer, apiErr)

		return
	}
	if _, err := webpair.ParseClaimRequest(data); err != nil {
		httpx.WriteError(writer, httpx.PayloadError(err))

		return
	}
	ok(writer, request)
}

func pairStart(writer http.ResponseWriter, request *http.Request) {
	data, apiErr := httpx.ReadBody(request)
	if apiErr == nil {
		_, err := webpair.ParsePairStartRequest(data)
		apiErr = httpx.PayloadError(err)
	}
	if apiErr != nil {
		httpx.WriteError(writer, apiErr)

		return
	}
	ok(writer, request)
}

func pairComplete(writer http.ResponseWriter, request *http.Request) {
	data, apiErr := httpx.ReadBody(request)
	if apiErr == nil {
		_, err := webpair.ParseCompleteRequest(data)
		apiErr = httpx.PayloadError(err)
	}
	if apiErr != nil {
		httpx.WriteError(writer, apiErr)

		return
	}
	noContent(writer, request)
}

func requireIfMatch(request *http.Request) *httpx.Error {
	hasMatch := request.Header.Get("If-Match") != ""
	hasNone := request.Header.Get("If-None-Match") != ""
	switch {
	case hasMatch && hasNone:
		return httpx.NewError(httpx.CodeBadRequest)
	case !hasMatch && !hasNone:
		return httpx.NewError(httpx.CodePreconditionNeeded)
	}

	return nil
}

func newTestServer(t *testing.T) *testServer {
	t.Helper()
	store := newTokens()
	server := &testServer{logs: &bytes.Buffer{}}
	now := time.Unix(1_000_000, 0)
	server.clock = &now
	server.phone = store.token(t, "known", httpx.Principal{Kind: httpx.KindPhone, DeviceID: validDeviceID})
	server.browser = store.token(t, "known", httpx.Principal{Kind: httpx.KindBrowser, DeviceID: validDeviceID})
	server.pending = store.token(t, "known", httpx.Principal{Kind: httpx.KindPending, DeviceID: validDeviceID, PairingID: validPairingID})
	server.revoked = store.token(t, "revoked", httpx.Principal{})
	server.broken = store.token(t, "failing", httpx.Principal{})
	const phone, browser = httpx.KindPhone, httpx.KindBrowser
	routes := []httpx.Route{
		{Pattern: "GET /v1/status", Class: httpx.ClassDefault, AllowHead: true, Handler: ok},
		{Pattern: "POST /v1/claim", Class: httpx.ClassStrict, Body: httpx.BodyJSON, MaxBody: httpx.MaxJSONBody, Handler: claim},
		{Pattern: "POST /v1/pair/start", Class: httpx.ClassStrict, Body: httpx.BodyJSON, MaxBody: httpx.MaxJSONBody, Handler: pairStart},
		{
			Pattern: "GET /v1/pair/{id}/status", Class: httpx.ClassDefault, ID: httpx.IDPairing,
			Auth: browser | httpx.KindPending, Handler: ok,
		},
		{
			Pattern: "POST /v1/pair/{id}/complete", Class: httpx.ClassDefault, ID: httpx.IDPairing, Auth: phone,
			Body: httpx.BodyJSON, MaxBody: httpx.MaxJSONBody, Handler: pairComplete,
		},
		{
			Pattern: "DELETE /v1/pair/{id}", Class: httpx.ClassDefault, ID: httpx.IDPairing,
			Auth: phone | browser | httpx.KindPending, Handler: noContent,
		},
		{
			Pattern: "PUT /v1/snapshot", Class: httpx.ClassDefault, Auth: phone, Body: httpx.BodyOctet,
			MaxBody: httpx.MaxSnapshotBody, Precondition: requireIfMatch, Handler: echoBody,
		},
		{Pattern: "GET /v1/snapshot", Class: httpx.ClassDefault, Auth: browser, Handler: ok},
		{Pattern: "GET /v1/devices", Class: httpx.ClassDefault, Auth: phone, Handler: ok},
		{Pattern: "DELETE /v1/devices/{id}", Class: httpx.ClassDefault, ID: httpx.IDDevice, Auth: phone, Handler: noContent},
		{Pattern: "DELETE /v1/devices/self", Class: httpx.ClassDefault, Auth: browser, Handler: noContent},
		{Pattern: "POST /v1/wipe", Class: httpx.ClassDefault, Auth: phone, Handler: noContent},
		{
			Pattern: "POST /v1/inbox", Class: httpx.ClassInbox, Auth: browser, Body: httpx.BodyOctet,
			MaxBody: httpx.MaxInboxBody, Handler: echoBody,
		},
		{Pattern: "GET /v1/inbox/mine", Class: httpx.ClassDefault, Auth: browser, Handler: ok},
		{Pattern: "DELETE /v1/inbox/{id}", Class: httpx.ClassInbox, ID: httpx.IDItem, Auth: browser, Handler: noContent},
		{Pattern: "GET /v1/inbox", Class: httpx.ClassDefault, Auth: phone, Handler: ok},
		{Pattern: "POST /v1/inbox/{id}/ack", Class: httpx.ClassInbox, ID: httpx.IDItem, Auth: phone, Handler: noContent},
		{Pattern: "GET /v1/boom", Class: httpx.ClassDefault, Handler: func(writer http.ResponseWriter, _ *http.Request) {
			writer.Header().Set("ETag", `"7"`)
			panic("secret-detail-4242 Bearer abc")
		}},
	}
	api, err := httpx.New(httpx.Config{
		Assets: fstest.MapFS{"index.html": {Data: []byte("<!doctype html>")}},
		Routes: routes,
		Auth:   store,
		Now:    func() time.Time { return *server.clock },
		Logger: slog.New(slog.NewTextHandler(server.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	server.handler = httpx.RequireLoopbackHost(api)

	return server
}

type call struct {
	method, path string
	headers      map[string][]string
	body         string
	contentLen   int64 // when non-zero, overrides the declared Content-Length
	host         string
	remote       string
	bearer       string
}

func (c call) request(t *testing.T) *http.Request {
	t.Helper()
	var body io.Reader
	if c.body != "" {
		body = strings.NewReader(c.body)
	}
	request := httptest.NewRequestWithContext(t.Context(), c.method, c.path, body)
	request.Host = "localhost:8080"
	if c.host != "" {
		request.Host = c.host
	}
	request.RemoteAddr = "127.0.0.1:5555"
	if c.remote != "" {
		request.RemoteAddr = c.remote
	}
	if c.bearer != "" {
		request.Header.Set("Authorization", "Bearer "+c.bearer)
	}
	for name, values := range c.headers {
		for _, value := range values {
			request.Header.Add(name, value)
		}
	}
	if c.contentLen != 0 {
		request.ContentLength = c.contentLen
	}

	return request
}

func (s *testServer) do(t *testing.T, c call) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	s.handler.ServeHTTP(recorder, c.request(t))

	return recorder
}

func assertSecurity(t *testing.T, recorder *httptest.ResponseRecorder) {
	t.Helper()
	header := recorder.Header()
	if got := header.Get("Content-Security-Policy"); got != httpx.ContentSecurityPolicy {
		t.Errorf("CSP = %q", got)
	}
	want := map[string]string{
		"Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY", "Cross-Origin-Opener-Policy": "same-origin",
		"Cross-Origin-Resource-Policy": "same-origin",
	}
	for name, value := range want {
		if got := header.Get(name); got != value {
			t.Errorf("%s = %q, want %q", name, got, value)
		}
	}
	if header.Get("Permissions-Policy") == "" || header.Get("X-Permitted-Cross-Domain-Policies") == "" {
		t.Errorf("missing Permissions-Policy or X-Permitted-Cross-Domain-Policies: %v", header)
	}
}

// assertError checks the status, the constant body and the headers of an error answer.
func assertError(t *testing.T, recorder *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	assertSecurity(t, recorder)
	if recorder.Code != status {
		t.Errorf("status = %d, want %d (body %s)", recorder.Code, status, recorder.Body)
	}
	if want := `{"error":"` + code + `"}`; recorder.Body.String() != want {
		t.Errorf("body = %q, want %q", recorder.Body.String(), want)
	}
	if got := recorder.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q", got)
	}
}

var jsonType = map[string][]string{"Content-Type": {"application/json"}}

func TestErrorPaths(t *testing.T) {
	big := int64(httpx.MaxJSONBody + 1)
	octet := map[string][]string{"Content-Type": {"application/octet-stream"}}
	octetMatch := map[string][]string{"Content-Type": {"application/octet-stream"}, "If-Match": {`"1"`}}
	server := newTestServer(t)
	cases := []struct {
		name   string
		call   call
		status int
		code   string
		allow  string
	}{
		// Routing: 404 and 405.
		{"unknown path", call{method: "GET", path: "/v1/nope"}, 404, "not_found", ""},
		{"unknown path POST", call{method: "POST", path: "/v1/nope"}, 404, "not_found", ""},
		{"bare v1", call{method: "GET", path: "/v1"}, 404, "not_found", ""},
		{"v1 slash", call{method: "GET", path: "/v1/"}, 404, "not_found", ""},
		{"trailing slash", call{method: "GET", path: "/v1/status/"}, 404, "not_found", ""},
		{"dot segments", call{method: "GET", path: "/v1/pair/../status"}, 404, "not_found", ""},
		{"double slash", call{method: "GET", path: "/v1//status"}, 404, "not_found", ""},
		{"HEAD unknown", call{method: "HEAD", path: "/v1/nope"}, 404, "not_found", ""},
		{"status POST", call{method: "POST", path: "/v1/status"}, 405, "method_not_allowed", "GET, HEAD"},
		{"status OPTIONS", call{method: "OPTIONS", path: "/v1/status"}, 405, "method_not_allowed", "GET, HEAD"},
		{"snapshot POST", call{method: "POST", path: "/v1/snapshot"}, 405, "method_not_allowed", "GET, PUT"},
		{"snapshot HEAD", call{method: "HEAD", path: "/v1/snapshot", bearer: server.browser}, 405, "method_not_allowed", "GET, PUT"},
		{"devices HEAD", call{method: "HEAD", path: "/v1/devices"}, 405, "method_not_allowed", "GET"},
		{"claim GET", call{method: "GET", path: "/v1/claim"}, 405, "method_not_allowed", "POST"},
		{"pair status PUT", call{method: "PUT", path: "/v1/pair/" + validPairingID + "/status"}, 405, "method_not_allowed", "GET"},
		{"pair HEAD", call{method: "HEAD", path: "/v1/pair/" + validPairingID}, 405, "method_not_allowed", "DELETE"},
		{"pair malformed id wrong method", call{method: "PUT", path: "/v1/pair/short/status"}, 404, "not_found", ""},
		{"pair malformed id", call{method: "GET", path: "/v1/pair/short/status", bearer: server.browser}, 404, "not_found", ""},
		{"pair id with padding", call{method: "DELETE", path: "/v1/pair/" + validPairingID + "="}, 404, "not_found", ""},
		{"pair id not canonical", call{method: "DELETE", path: "/v1/pair/" + validPairingID[:42] + "h"}, 404, "not_found", ""},
		{"device malformed id", call{method: "DELETE", path: "/v1/devices/not-a-uuid", bearer: server.phone}, 404, "not_found", ""},
		{"device upper-case id", call{method: "DELETE", path: "/v1/devices/" + strings.ToUpper(validDeviceID), bearer: server.phone}, 404, "not_found", ""},
		{"device wrong method malformed", call{method: "GET", path: "/v1/devices/xyz"}, 404, "not_found", ""},
		{"device wrong method", call{method: "GET", path: "/v1/devices/" + validDeviceID}, 405, "method_not_allowed", "DELETE"},
		{"self wrong method", call{method: "GET", path: "/v1/devices/self"}, 405, "method_not_allowed", "DELETE"},
		{"wipe GET", call{method: "GET", path: "/v1/wipe"}, 405, "method_not_allowed", "POST"},
		// The inbox routes: the literal mine is not an {id}, so DELETE /v1/inbox/mine is the wrong
		// method for a served path (405), while a malformed {id} is 404.
		{"inbox HEAD", call{method: "HEAD", path: "/v1/inbox", bearer: server.phone}, 405, "method_not_allowed", "GET, POST"},
		{"inbox PUT", call{method: "PUT", path: "/v1/inbox", bearer: server.phone}, 405, "method_not_allowed", "GET, POST"},
		{"inbox POST by the phone", call{method: "POST", path: "/v1/inbox", bearer: server.phone, body: "x", headers: map[string][]string{"Content-Type": {"application/octet-stream"}}}, 403, "forbidden", ""},
		{"inbox mine by the phone", call{method: "GET", path: "/v1/inbox/mine", bearer: server.phone}, 403, "forbidden", ""},
		{"inbox mine HEAD", call{method: "HEAD", path: "/v1/inbox/mine", bearer: server.browser}, 405, "method_not_allowed", "GET"},
		{"inbox mine DELETE", call{method: "DELETE", path: "/v1/inbox/mine", bearer: server.browser}, 405, "method_not_allowed", "GET"},
		{"inbox mine POST", call{method: "POST", path: "/v1/inbox/mine", bearer: server.browser}, 405, "method_not_allowed", "GET"},
		{"inbox item GET", call{method: "GET", path: "/v1/inbox/" + validDeviceID, bearer: server.browser}, 405, "method_not_allowed", "DELETE"},
		{"inbox item malformed", call{method: "DELETE", path: "/v1/inbox/x", bearer: server.browser}, 404, "not_found", ""},
		{"inbox item malformed wrong method", call{method: "GET", path: "/v1/inbox/x", bearer: server.browser}, 404, "not_found", ""},
		{"inbox item upper case", call{method: "DELETE", path: "/v1/inbox/" + strings.ToUpper(validDeviceID), bearer: server.browser}, 404, "not_found", ""},
		{"inbox ack GET", call{method: "GET", path: "/v1/inbox/" + validDeviceID + "/ack", bearer: server.phone}, 405, "method_not_allowed", "POST"},
		{"inbox ack PUT", call{method: "PUT", path: "/v1/inbox/" + validDeviceID + "/ack"}, 405, "method_not_allowed", "POST"},
		{"inbox ack malformed", call{method: "DELETE", path: "/v1/inbox/x/ack"}, 404, "not_found", ""},
		{"inbox ack malformed POST", call{method: "POST", path: "/v1/inbox/x/ack", bearer: server.phone}, 404, "not_found", ""},
		// Origin.
		{"foreign origin", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Origin": {"https://evil.example"}}}, 403, "forbidden_origin", ""},
		{"null origin", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Origin": {"null"}}}, 403, "forbidden_origin", ""},
		{"origin other loopback host", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Origin": {"http://127.0.0.1:8080"}}}, 403, "forbidden_origin", ""},
		{"origin other port", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Origin": {"http://localhost:9"}}}, 403, "forbidden_origin", ""},
		{"origin https", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Origin": {"https://localhost:8080"}}}, 403, "forbidden_origin", ""},
		{"two origins", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Origin": {"http://localhost:8080", "http://localhost:8080"}}}, 403, "forbidden_origin", ""},
		{"empty origin", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Origin": {""}}}, 403, "forbidden_origin", ""},
		{"origin before auth", call{method: "GET", path: "/v1/devices", headers: map[string][]string{"Origin": {"https://evil.example"}}}, 403, "forbidden_origin", ""},
		// Headers.
		{"duplicate authorization", call{method: "GET", path: "/v1/devices", headers: map[string][]string{"Authorization": {"Bearer a", "Bearer b"}}}, 400, "bad_request", ""},
		{"duplicate content type", call{method: "POST", path: "/v1/claim", headers: map[string][]string{"Content-Type": {"application/json", "application/json"}}, body: "{}"}, 400, "bad_request", ""},
		{"duplicate content type on GET", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Content-Type": {"a/b", "a/b"}}}, 400, "bad_request", ""},
		// Authentication.
		{"no authorization", call{method: "GET", path: "/v1/devices"}, 401, "unauthorized", ""},
		{"basic scheme", call{method: "GET", path: "/v1/devices", headers: map[string][]string{"Authorization": {"Basic " + server.phone}}}, 401, "unauthorized", ""},
		{"no token", call{method: "GET", path: "/v1/devices", headers: map[string][]string{"Authorization": {"Bearer"}}}, 401, "unauthorized", ""},
		{"short token", call{method: "GET", path: "/v1/devices", bearer: "abc"}, 401, "unauthorized", ""},
		{"padded token", call{method: "GET", path: "/v1/devices", bearer: server.phone + "="}, 401, "unauthorized", ""},
		{"token with space", call{method: "GET", path: "/v1/devices", bearer: server.phone + " x"}, 401, "unauthorized", ""},
		{"standard alphabet", call{method: "GET", path: "/v1/devices", bearer: strings.Repeat("+", 43)}, 401, "unauthorized", ""},
		{"non canonical trailing bits", call{method: "GET", path: "/v1/devices", bearer: server.phone[:42] + "B"}, 401, "unauthorized", ""},
		{"unknown token", call{method: "GET", path: "/v1/devices", bearer: strings.Repeat("A", 43)}, 401, "unknown_device", ""},
		{"revoked token", call{method: "GET", path: "/v1/devices", bearer: server.revoked}, 401, "device_revoked", ""},
		{"revoked beats wrong kind", call{method: "GET", path: "/v1/snapshot", bearer: server.revoked}, 401, "device_revoked", ""},
		{"lookup failure", call{method: "GET", path: "/v1/devices", bearer: server.broken}, 500, "internal", ""},
		{"browser on phone route", call{method: "GET", path: "/v1/devices", bearer: server.browser}, 403, "forbidden", ""},
		{"phone on browser route", call{method: "GET", path: "/v1/snapshot", bearer: server.phone}, 403, "forbidden", ""},
		{"pending on phone route", call{method: "GET", path: "/v1/devices", bearer: server.pending}, 403, "forbidden", ""},
		{"pending on browser route", call{method: "GET", path: "/v1/snapshot", bearer: server.pending}, 403, "forbidden", ""},
		{"pending on self", call{method: "DELETE", path: "/v1/devices/self", bearer: server.pending}, 403, "forbidden", ""},
		{"pending on wipe", call{method: "POST", path: "/v1/wipe", bearer: server.pending}, 403, "forbidden", ""},
		{"browser on wipe", call{method: "POST", path: "/v1/wipe", bearer: server.browser}, 403, "forbidden", ""},
		{"phone on self", call{method: "DELETE", path: "/v1/devices/self", bearer: server.phone}, 403, "forbidden", ""},
		{"complete needs phone", call{method: "POST", path: "/v1/pair/" + validPairingID + "/complete", bearer: server.browser, headers: jsonType, body: "{}"}, 403, "forbidden", ""},
		{"auth before body check", call{method: "POST", path: "/v1/pair/" + validPairingID + "/complete", body: "{}"}, 401, "unauthorized", ""},
		// Bodies.
		{"GET with body", call{method: "GET", path: "/v1/status", body: "x"}, 400, "bad_request", ""},
		{"wipe with body", call{method: "POST", path: "/v1/wipe", bearer: server.phone, body: "{}", headers: jsonType}, 400, "bad_request", ""},
		{"devices with body", call{method: "GET", path: "/v1/devices", bearer: server.phone, body: "x"}, 400, "bad_request", ""},
		{"claim no content type", call{method: "POST", path: "/v1/claim", body: "{}"}, 415, "unsupported_media_type", ""},
		{"claim text", call{method: "POST", path: "/v1/claim", body: "{}", headers: map[string][]string{"Content-Type": {"text/plain"}}}, 415, "unsupported_media_type", ""},
		{"claim form", call{method: "POST", path: "/v1/claim", body: "a=b", headers: map[string][]string{"Content-Type": {"application/x-www-form-urlencoded"}}}, 415, "unsupported_media_type", ""},
		{"claim garbage type", call{method: "POST", path: "/v1/claim", body: "{}", headers: map[string][]string{"Content-Type": {"application/json;;;"}}}, 415, "unsupported_media_type", ""},
		{"claim latin1", call{method: "POST", path: "/v1/claim", body: "{}", headers: map[string][]string{"Content-Type": {"application/json; charset=latin1"}}}, 415, "unsupported_media_type", ""},
		{"claim extra parameter", call{method: "POST", path: "/v1/claim", body: "{}", headers: map[string][]string{"Content-Type": {"application/json; charset=utf-8; x=y"}}}, 415, "unsupported_media_type", ""},
		{"claim octet", call{method: "POST", path: "/v1/claim", body: "{}", headers: octet}, 415, "unsupported_media_type", ""},
		{"claim empty without type", call{method: "POST", path: "/v1/claim"}, 415, "unsupported_media_type", ""},
		{"claim too large", call{method: "POST", path: "/v1/claim", headers: jsonType, body: "{}", contentLen: big}, 413, "payload_too_large", ""},
		{"claim 4 KiB body over the wire cap", call{method: "POST", path: "/v1/claim", headers: jsonType, body: strings.Repeat(" ", httpx.MaxJSONBody+1), contentLen: -1}, 413, "payload_too_large", ""},
		{"claim empty body", call{method: "POST", path: "/v1/claim", headers: jsonType}, 400, "bad_request", ""},
		{"claim not json", call{method: "POST", path: "/v1/claim", headers: jsonType, body: "nope"}, 400, "bad_request", ""},
		{"snapshot json type", call{method: "PUT", path: "/v1/snapshot", bearer: server.phone, headers: map[string][]string{"Content-Type": {"application/json"}, "If-Match": {`"1"`}}, body: "x"}, 415, "unsupported_media_type", ""},
		{"snapshot octet with parameter", call{method: "PUT", path: "/v1/snapshot", bearer: server.phone, headers: map[string][]string{"Content-Type": {"application/octet-stream; charset=utf-8"}, "If-Match": {`"1"`}}, body: "x"}, 415, "unsupported_media_type", ""},
		{"snapshot too large", call{method: "PUT", path: "/v1/snapshot", bearer: server.phone, headers: octetMatch, body: "x", contentLen: httpx.MaxSnapshotBody + 1}, 413, "payload_too_large", ""},
		{"snapshot wrong type and too large: 415 first", call{method: "PUT", path: "/v1/snapshot", bearer: server.phone, headers: map[string][]string{"If-Match": {`"1"`}}, body: "x", contentLen: httpx.MaxSnapshotBody + 1}, 415, "unsupported_media_type", ""},
		// Snapshot order: token, precondition, media type, size.
		{"snapshot no token", call{method: "PUT", path: "/v1/snapshot", headers: octet, body: "x"}, 401, "unauthorized", ""},
		{"snapshot wrong kind before precondition", call{method: "PUT", path: "/v1/snapshot", bearer: server.browser, headers: octet, body: "x"}, 403, "forbidden", ""},
		{"snapshot no precondition", call{method: "PUT", path: "/v1/snapshot", bearer: server.phone, headers: octet, body: "x"}, 428, "precondition_required", ""},
		{"snapshot no precondition before 415", call{method: "PUT", path: "/v1/snapshot", bearer: server.phone, body: "x"}, 428, "precondition_required", ""},
		{"snapshot both preconditions", call{method: "PUT", path: "/v1/snapshot", bearer: server.phone, body: "x", headers: map[string][]string{"If-Match": {`"1"`}, "If-None-Match": {"*"}}}, 400, "bad_request", ""},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			fresh := newTestServer(t)
			// Tokens differ per server; re-issue them so the case's token names resolve.
			test.call = remap(test.call, server, fresh)
			recorder := fresh.do(t, test.call)
			assertError(t, recorder, test.status, test.code)
			if got := recorder.Header().Get("Allow"); got != test.allow {
				t.Errorf("Allow = %q, want %q", got, test.allow)
			}
		})
	}
}

// remap swaps the tokens of one test server for the same roles on another, so a table can be
// written once and each case still runs against fresh rate limiters.
func remap(c call, from, to *testServer) call {
	swap := map[string]string{
		from.phone: to.phone, from.browser: to.browser, from.pending: to.pending,
		from.revoked: to.revoked, from.broken: to.broken,
	}
	if replacement, ok := swap[c.bearer]; ok {
		c.bearer = replacement
	}
	headers := map[string][]string{}
	for name, values := range c.headers {
		copied := make([]string, len(values))
		for index, value := range values {
			for old, replacement := range swap {
				value = strings.ReplaceAll(value, old, replacement)
			}
			copied[index] = value
		}
		headers[name] = copied
	}
	c.headers = headers

	return c
}

func TestChunkedBodiesAreRefusedOnBodylessRoutes(t *testing.T) {
	server := newTestServer(t)
	request := call{method: "GET", path: "/v1/status"}.request(t)
	request.ContentLength = -1
	request.TransferEncoding = []string{"chunked"}
	request.Body = io.NopCloser(strings.NewReader(""))
	recorder := httptest.NewRecorder()
	server.handler.ServeHTTP(recorder, request)
	assertError(t, recorder, 400, "bad_request")
}

func TestSuccessPathsCarryTheHeaders(t *testing.T) {
	server := newTestServer(t)
	for _, test := range []struct {
		name   string
		call   call
		status int
		body   string
	}{
		{"status", call{method: "GET", path: "/v1/status"}, 200, `{"ok":true}`},
		{"own origin", call{method: "GET", path: "/v1/status", headers: map[string][]string{"Origin": {"http://localhost:8080"}}}, 200, `{"ok":true}`},
		{"own origin, mixed case host", call{method: "GET", path: "/v1/status", host: "LocalHost:8080", headers: map[string][]string{"Origin": {"http://localhost:8080"}}}, 200, `{"ok":true}`},
		{"own origin on 127.0.0.1", call{method: "GET", path: "/v1/status", host: "127.0.0.1:8080", headers: map[string][]string{"Origin": {"http://127.0.0.1:8080"}}}, 200, `{"ok":true}`},
		{"own origin on ::1", call{method: "GET", path: "/v1/status", host: "[::1]:8080", headers: map[string][]string{"Origin": {"http://[::1]:8080"}}}, 200, `{"ok":true}`},
		{"own origin, no port", call{method: "GET", path: "/v1/status", host: "localhost", headers: map[string][]string{"Origin": {"http://localhost"}}}, 200, `{"ok":true}`},
		{"phone devices", call{method: "GET", path: "/v1/devices", bearer: server.phone}, 200, `{"ok":true}`},
		{"authorization scheme is case-insensitive", call{method: "GET", path: "/v1/devices", headers: map[string][]string{"Authorization": {"bearer " + server.phone}}}, 200, `{"ok":true}`},
		{"pending on its status", call{method: "GET", path: "/v1/pair/" + validPairingID + "/status", bearer: server.pending}, 200, `{"ok":true}`},
		{"browser on pair status", call{method: "GET", path: "/v1/pair/" + validPairingID + "/status", bearer: server.browser}, 200, `{"ok":true}`},
		{"pending cancels", call{method: "DELETE", path: "/v1/pair/" + validPairingID, bearer: server.pending}, 204, ""},
		{"phone cancels", call{method: "DELETE", path: "/v1/pair/" + validPairingID, bearer: server.phone}, 204, ""},
		{"revoke by id", call{method: "DELETE", path: "/v1/devices/" + validDeviceID, bearer: server.phone}, 204, ""},
		{"revoke self", call{method: "DELETE", path: "/v1/devices/self", bearer: server.browser}, 204, ""},
		{"wipe", call{method: "POST", path: "/v1/wipe", bearer: server.phone}, 204, ""},
		{"wipe with explicit zero length", call{method: "POST", path: "/v1/wipe", bearer: server.phone, contentLen: 0}, 204, ""},
		{"json with charset", call{method: "POST", path: "/v1/pair/" + validPairingID + "/complete", bearer: server.phone, headers: map[string][]string{"Content-Type": {"Application/JSON; charset=UTF-8"}}, body: `{}`}, 400, `{"error":"bad_request"}`},
		{"snapshot", call{method: "PUT", path: "/v1/snapshot", bearer: server.phone, headers: map[string][]string{"Content-Type": {"application/octet-stream"}, "If-None-Match": {"*"}}, body: "abcd"}, 200, `{"read":4}`},
		{"asset", call{method: "GET", path: "/"}, 200, "<!doctype html>"},
	} {
		t.Run(test.name, func(t *testing.T) {
			recorder := server.do(t, test.call)
			assertSecurity(t, recorder)
			if recorder.Code != test.status {
				t.Errorf("status = %d, want %d (%s)", recorder.Code, test.status, recorder.Body)
			}
			if test.body != "" && recorder.Body.String() != test.body {
				t.Errorf("body = %q, want %q", recorder.Body, test.body)
			}
		})
	}
}

func TestPrincipalReachesTheHandler(t *testing.T) {
	store := newTokens()
	token := store.token(t, "known", httpx.Principal{Kind: httpx.KindPending, DeviceID: validDeviceID, PairingID: validPairingID})
	var got httpx.Principal
	handler, err := httpx.New(httpx.Config{
		Assets: fstest.MapFS{}, Auth: store,
		Routes: []httpx.Route{{
			Pattern: "GET /v1/pair/{id}/status", ID: httpx.IDPairing, Auth: httpx.KindPending,
			Handler: func(writer http.ResponseWriter, request *http.Request) {
				got, _ = httpx.PrincipalFrom(request.Context())
				noContent(writer, request)
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, call{method: "GET", path: "/v1/pair/" + validPairingID + "/status", bearer: token}.request(t))
	if recorder.Code != 204 || got.Kind != httpx.KindPending || got.PairingID != validPairingID || got.DeviceID != validDeviceID {
		t.Fatalf("status %d, principal %+v", recorder.Code, got)
	}
}

func TestHeadOnlyOnStatus(t *testing.T) {
	server := httptest.NewServer(newTestServer(t).handler)
	defer server.Close()
	// head returns the status, the CSP header and the number of body bytes of a HEAD request.
	head := func(path string) (int, string, int) {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodHead, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = response.Body.Close() }()
		body, _ := io.ReadAll(response.Body)

		return response.StatusCode, response.Header.Get("Content-Security-Policy"), len(body)
	}
	status, policy, size := head("/v1/status")
	if status != 200 || size != 0 || policy != httpx.ContentSecurityPolicy {
		t.Errorf("HEAD /v1/status = %d, CSP %q, %d body bytes", status, policy, size)
	}
	for _, path := range []string{"/v1/snapshot", "/v1/devices", "/v1/pair/" + validPairingID + "/status"} {
		if status, _, _ := head(path); status != 405 {
			t.Errorf("HEAD %s = %d, want 405", path, status)
		}
	}
	if status, _, _ := head("/v1/events"); status != 404 {
		t.Errorf("HEAD of an unregistered route = %d, want 404", status)
	}
}

func TestRateLimitClassesAndKeys(t *testing.T) {
	server := newTestServer(t)
	strict := call{method: "POST", path: "/v1/pair/start", headers: jsonType, body: "{}"}
	for index := 1; index <= httpx.StrictPerMinute; index++ {
		if recorder := server.do(t, strict); recorder.Code != 400 {
			t.Fatalf("strict request %d = %d", index, recorder.Code)
		}
	}
	assertError(t, server.do(t, strict), 429, "rate_limited")
	if got := server.do(t, strict).Header().Get("Retry-After"); got != "60" {
		t.Errorf("Retry-After = %q", got)
	}
	// The default class is a separate bucket for the same caller.
	if recorder := server.do(t, call{method: "GET", path: "/v1/status"}); recorder.Code != 200 {
		t.Fatalf("default class after strict exhaustion = %d", recorder.Code)
	}
	// Another remote address has its own strict bucket.
	other := strict
	other.remote = "[::1]:7"
	if recorder := server.do(t, other); recorder.Code != 400 {
		t.Fatalf("another IP = %d", recorder.Code)
	}
	// A minute later the window resets.
	*server.clock = server.clock.Add(time.Minute)
	if recorder := server.do(t, strict); recorder.Code != 400 {
		t.Fatalf("after the window = %d", recorder.Code)
	}
	// Default: 120 per minute.
	for index := 1; index <= httpx.DefaultPerMinute; index++ {
		if recorder := server.do(t, call{method: "GET", path: "/v1/status"}); recorder.Code != 200 {
			t.Fatalf("default request %d = %d", index, recorder.Code)
		}
	}
	assertError(t, server.do(t, call{method: "GET", path: "/v1/status"}), 429, "rate_limited")
	// Unrouted paths and assets are not counted.
	if recorder := server.do(t, call{method: "GET", path: "/v1/nope"}); recorder.Code != 404 {
		t.Fatalf("404 path under exhaustion = %d", recorder.Code)
	}
	if recorder := server.do(t, call{method: "GET", path: "/"}); recorder.Code != 200 {
		t.Fatalf("asset under exhaustion = %d", recorder.Code)
	}
}

func TestRateLimitKeyIsTheTailscaleLogin(t *testing.T) {
	store := newTokens()
	handler, err := httpx.New(httpx.Config{
		Assets: fstest.MapFS{}, Auth: store,
		Routes: []httpx.Route{{Pattern: "POST /v1/claim", Class: httpx.ClassStrict, Body: httpx.BodyJSON, MaxBody: 10, Handler: ok}},
	})
	if err != nil {
		t.Fatal(err)
	}
	send := func(login string) int {
		request := call{method: "POST", path: "/v1/claim", headers: jsonType, body: "{}"}.request(t)
		if login != "" {
			request.Header.Set("Tailscale-User-Login", login)
		}
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)

		return recorder.Code
	}
	for range httpx.StrictPerMinute {
		if code := send("alice@example.com"); code != 200 {
			t.Fatalf("alice = %d", code)
		}
	}
	if code := send("alice@example.com"); code != 429 {
		t.Fatalf("alice over the limit = %d", code)
	}
	// The same IP, another user: its own bucket. And the IP alone is yet another one.
	if code := send("bob@example.com"); code != 200 {
		t.Fatalf("bob = %d", code)
	}
	if code := send(""); code != 200 {
		t.Fatalf("no login = %d", code)
	}
}

func TestPanicIs500WithNoDetail(t *testing.T) {
	server := newTestServer(t)
	recorder := server.do(t, call{method: "GET", path: "/v1/boom"})
	assertError(t, recorder, 500, "internal")
	if recorder.Header().Get("ETag") != "" {
		t.Error("a header from the panicking handler survived")
	}
	logs := server.logs.String()
	if strings.Contains(recorder.Body.String(), "secret") || strings.Contains(logs, "secret-detail") ||
		strings.Contains(logs, "Bearer abc") {
		t.Errorf("panic value leaked: response %q, logs %q", recorder.Body, logs)
	}
	if !strings.Contains(logs, "handler panic") || !strings.Contains(logs, "status=500") {
		t.Errorf("panic was not logged: %s", logs)
	}
}

func TestPanicAfterTheHeaderKeepsTheStatus(t *testing.T) {
	handler, err := httpx.New(httpx.Config{
		Assets: fstest.MapFS{},
		Routes: []httpx.Route{{Pattern: "GET /v1/x", Handler: func(writer http.ResponseWriter, _ *http.Request) {
			writer.WriteHeader(http.StatusAccepted)
			panic("late")
		}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, call{method: "GET", path: "/v1/x"}.request(t))
	if recorder.Code != http.StatusAccepted || recorder.Body.Len() != 0 {
		t.Fatalf("status %d, body %q", recorder.Code, recorder.Body)
	}
}

func TestMisdirectedIsAConstantJSONError(t *testing.T) {
	server := newTestServer(t)
	for _, test := range []call{
		{method: "GET", path: "/v1/status", host: "evil.example"},
		{method: "GET", path: "/", host: "evil.example"},
		{method: "POST", path: "/v1/claim", host: "100.64.0.1:8080"},
		{method: "GET", path: "/v1/status", headers: map[string][]string{"Tailscale-User-Login": {"alice@example.com"}}},
	} {
		assertError(t, server.do(t, test), 421, "misdirected")
	}
}

func TestLogLineHasNoSecrets(t *testing.T) {
	server := newTestServer(t)
	path := "/v1/pair/" + validPairingID + "/status"
	server.do(t, call{method: "GET", path: path, bearer: server.pending})
	server.do(t, call{method: "GET", path: "/v1/pair/" + validPairingID + "zzz/status", bearer: server.pending})
	server.do(t, call{method: "GET", path: "/v1/nope-" + "zzz"})
	server.do(t, call{method: "POST", path: "/v1/claim", headers: jsonType, body: `{"setup_token":"SECRETBODYTEXT"}`})
	logs := server.logs.String()
	for _, secret := range []string{server.pending, validPairingID, "SECRETBODYTEXT", "Bearer", "zzz"} {
		if strings.Contains(logs, secret) {
			t.Errorf("log contains %q:\n%s", secret, logs)
		}
	}
	for _, want := range []string{
		`method=GET route="GET /v1/pair/{id}/status" status=200`,
		`route=unmatched status=404`, `route="GET /v1/pair/{id}/status" status=404`, `method=POST route="POST /v1/claim" status=400`, "duration_ms=",
	} {
		if !strings.Contains(logs, want) {
			t.Errorf("log lacks %q:\n%s", want, logs)
		}
	}
}

func TestStreamingOutlivesTheServerWriteTimeout(t *testing.T) {
	handler, err := httpx.New(httpx.Config{
		Assets: fstest.MapFS{},
		Routes: []httpx.Route{{Pattern: "GET /v1/long", Handler: func(writer http.ResponseWriter, _ *http.Request) {
			controller := http.NewResponseController(writer)
			if err := controller.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
				http.Error(writer, err.Error(), http.StatusInternalServerError)

				return
			}
			writer.Header().Set("Content-Type", "text/event-stream")
			writer.WriteHeader(http.StatusOK)
			_ = controller.Flush()
			time.Sleep(600 * time.Millisecond)
			_, _ = io.WriteString(writer, "late\n")
			_ = controller.Flush()
		}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(handler)
	server.Config.WriteTimeout = 200 * time.Millisecond
	server.Start()
	defer server.Close()
	response, err := http.Get(server.URL + "/v1/long") //nolint:noctx // test against a local server
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	body, err := io.ReadAll(response.Body)
	if err != nil || string(body) != "late\n" {
		t.Fatalf("body %q, error %v: the server-wide WriteTimeout cut the stream", body, err)
	}
}

func TestNewRejectsBadRouteTables(t *testing.T) {
	good := httpx.Route{Pattern: "GET /v1/x", Handler: ok}
	mutate := func(change func(*httpx.Route)) []httpx.Route {
		route := good
		change(&route)

		return []httpx.Route{route}
	}
	for name, routes := range map[string][]httpx.Route{
		"no method":         mutate(func(r *httpx.Route) { r.Pattern = "/v1/x" }),
		"HEAD pattern":      mutate(func(r *httpx.Route) { r.Pattern = "HEAD /v1/x" }),
		"outside v1":        mutate(func(r *httpx.Route) { r.Pattern = "GET /x" }),
		"no handler":        mutate(func(r *httpx.Route) { r.Handler = nil }),
		"duplicate":         {good, good},
		"auth without auth": mutate(func(r *httpx.Route) { r.Auth = httpx.KindPhone }),
		"head on POST":      mutate(func(r *httpx.Route) { r.Pattern = "POST /v1/x"; r.AllowHead = true }),
		"cap without body":  mutate(func(r *httpx.Route) { r.MaxBody = 5 }),
		"body without cap":  mutate(func(r *httpx.Route) { r.Body = httpx.BodyJSON }),
		"id without kind":   mutate(func(r *httpx.Route) { r.Pattern = "GET /v1/x/{id}" }),
		"kind without id":   mutate(func(r *httpx.Route) { r.ID = httpx.IDDevice }),
	} {
		if _, err := httpx.New(httpx.Config{Assets: fstest.MapFS{}, Routes: routes}); err == nil {
			t.Errorf("%s: New accepted the table", name)
		}
	}
}

// TestPayloadErrorMapsTheVectors posts every claim and pairing request vector to a route and
// checks the status: a valid body is 200, payload.malformed is 400, and every other payload code,
// payload.unsupported included, is 422.
func TestPayloadErrorMapsTheVectors(t *testing.T) {
	server := newTestServer(t)
	type vector struct {
		Kind   string `json:"kind"`
		Name   string `json:"name"`
		Input  string `json:"input"`
		Expect struct {
			OK   bool   `json:"ok"`
			Code string `json:"code"`
		} `json:"expect"`
	}
	var checked int
	for _, file := range []string{"claim-v1.json", "pair-v1.json"} {
		data, err := os.ReadFile("../../spec/vectors/" + file) //nolint:gosec // fixed test paths
		if err != nil {
			t.Fatal(err)
		}
		var parsed struct {
			Cases []vector `json:"cases"`
		}
		if err := json.Unmarshal(data, &parsed); err != nil {
			t.Fatal(err)
		}
		for _, c := range parsed.Cases {
			var request call
			switch c.Kind {
			case "claim_request":
				request = call{method: "POST", path: "/v1/claim"}
			case "pair_start_request":
				request = call{method: "POST", path: "/v1/pair/start"}
			case "complete_request":
				request = call{method: "POST", path: "/v1/pair/" + validPairingID + "/complete", bearer: server.phone}
			default:
				continue
			}
			request.headers = jsonType
			request.body = c.Input
			if request.body == "" {
				request.body = " " // an empty string would send no body; whitespace is still not JSON
			}
			want := http.StatusUnprocessableEntity
			switch {
			case c.Expect.OK && c.Kind == "complete_request":
				want = http.StatusNoContent
			case c.Expect.OK:
				want = http.StatusOK
			case c.Expect.Code == webpair.CodeMalformed:
				want = http.StatusBadRequest
			}
			// A fresh server per request keeps the strict limiter out of the way.
			fresh := newTestServer(t)
			request = remap(request, server, fresh)
			recorder := fresh.do(t, request)
			if recorder.Code != want {
				t.Errorf("%s %s: status %d, want %d (code %s, body %s)", file, c.Name, recorder.Code, want, c.Expect.Code, recorder.Body)
			}
			if want == 400 || want == 422 {
				code := map[int]string{400: "bad_request", 422: "invalid_payload"}[want]
				if recorder.Body.String() != `{"error":"`+code+`"}` {
					t.Errorf("%s %s: body %s", file, c.Name, recorder.Body)
				}
			}
			checked++
		}
	}
	if checked < 100 {
		t.Fatalf("only %d vector requests were checked", checked)
	}
}

func TestPayloadErrorWithRealKeys(t *testing.T) {
	key := func() string {
		private, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}

		return specenc.EncodeB64(private.PublicKey().Bytes())
	}
	token := specenc.EncodeB64(bytes.Repeat([]byte{7}, 32))
	valid := string(webpair.ClaimRequest{PhoneInboxPublicKey: key(), PhoneSigningPublicKey: key(), SetupToken: token}.Encode())
	for _, test := range []struct {
		name, body string
		status     int
	}{
		{"valid", valid, 200},
		{"duplicate member", strings.Replace(valid, `"v":1`, `"v":1,"v":1`, 1), 400},
		{"unknown member", strings.Replace(valid, `"v":1`, `"v":1,"extra":true`, 1), 400},
		{"missing member", strings.Replace(valid, `,"v":1`, ``, 1), 400},
		{"unsupported v", strings.Replace(valid, `"v":1`, `"v":2`, 1), 422},
		{"unsupported protocol", strings.Replace(valid, `ln-web-claim`, `ln-web-other`, 1), 422},
		{"bad token", strings.Replace(valid, token, "short", 1), 422},
		{"trailing data", valid + " x", 400},
	} {
		t.Run(test.name, func(t *testing.T) {
			recorder := newTestServer(t).do(t, call{method: "POST", path: "/v1/claim", headers: jsonType, body: test.body})
			if recorder.Code != test.status {
				t.Errorf("status = %d, want %d", recorder.Code, test.status)
			}
		})
	}
	if httpx.PayloadError(nil) != nil {
		t.Error("PayloadError(nil) is not nil")
	}
	if got := httpx.PayloadError(io.EOF); got.Code() != httpx.CodeInternal {
		t.Errorf("an error with no spec code mapped to %s", got.Code())
	}
}

// The inbox class (Phase 3) has its own bucket of 600 a minute; the three routes it covers do not
// count against default, and default traffic does not count against it.
func TestInboxRateClassIsSeparate(t *testing.T) {
	server := newTestServer(t)
	del := call{method: "DELETE", path: "/v1/inbox/" + validDeviceID, bearer: server.browser}
	ack := call{method: "POST", path: "/v1/inbox/" + validDeviceID + "/ack", bearer: server.phone}
	post := call{
		method: "POST", path: "/v1/inbox", bearer: server.browser, body: "x",
		headers: map[string][]string{"Content-Type": {"application/octet-stream"}},
	}
	status := call{method: "GET", path: "/v1/status"}
	// 600 inbox requests of all three routes pass, and the 601st is 429.
	for index := 1; index <= httpx.InboxPerMinute; index++ {
		c := []call{post, del, ack}[index%3]
		if recorder := server.do(t, c); recorder.Code >= 400 {
			t.Fatalf("inbox request %d (%s %s) = %d", index, c.method, c.path, recorder.Code)
		}
	}
	for _, c := range []call{post, del, ack} {
		assertError(t, server.do(t, c), 429, "rate_limited")
	}
	// Inbox traffic did not touch the default bucket: all 120 pass, then the 121st is 429.
	for index := 1; index <= httpx.DefaultPerMinute; index++ {
		if recorder := server.do(t, status); recorder.Code != 200 {
			t.Fatalf("default request %d after inbox exhaustion = %d", index, recorder.Code)
		}
	}
	assertError(t, server.do(t, status), 429, "rate_limited")
	// And the reverse: after the window, default exhaustion leaves the inbox bucket full.
	*server.clock = server.clock.Add(time.Minute)
	for index := 1; index <= httpx.DefaultPerMinute; index++ {
		server.do(t, status)
	}
	assertError(t, server.do(t, status), 429, "rate_limited")
	if recorder := server.do(t, post); recorder.Code != 200 {
		t.Fatalf("inbox request after default exhaustion = %d", recorder.Code)
	}
	for index := 2; index <= httpx.InboxPerMinute; index++ {
		if recorder := server.do(t, del); recorder.Code != 204 {
			t.Fatalf("inbox request %d = %d", index, recorder.Code)
		}
	}
	assertError(t, server.do(t, del), 429, "rate_limited")
}

func TestStrictLimitIsPerSourceAndAuthLimiterIsolation(t *testing.T) {
	fresh := newTestServer(t)
	// One source far over its own strict limit must not stop another source from setting up or pairing.
	start := func(remote string) *httptest.ResponseRecorder {
		return fresh.do(t, call{method: "POST", path: "/v1/pair/start", remote: remote, headers: jsonType, body: "{}"})
	}
	for i := range 10 * httpx.StrictPerMinute {
		want := 400
		if i >= httpx.StrictPerMinute {
			want = 429
		}
		if rec := start("10.0.0.1:1234"); rec.Code != want {
			t.Fatalf("strict request %d = %d, want %d", i+1, rec.Code, want)
		}
	}
	if rec := start("10.0.0.2:1234"); rec.Code != 400 {
		t.Fatalf("another source = %d, want 400", rec.Code)
	}

	// Flooding 4,100 distinct unauthenticated keys on GET /v1/status (exceeding the 4,096-entry
	// unauthenticated table) must never block an authenticated device on GET /v1/devices or
	// GET /v1/snapshot.
	for i := range 4100 {
		ip := "10." + itoa((i>>16)&0xff) + "." + itoa((i>>8)&0xff) + "." + itoa(i&0xff) + ":1"
		fresh.do(t, call{method: "GET", path: "/v1/status", remote: ip})
	}
	assertError(t, fresh.do(t, call{method: "GET", path: "/v1/status", remote: "192.0.2.99:1"}), 429, "rate_limited")
	// Authenticated phone and browser remain unaffected.
	if rec := fresh.do(t, call{method: "GET", path: "/v1/devices", bearer: fresh.phone, remote: "192.0.2.99:1"}); rec.Code != 200 {
		t.Fatalf("authenticated phone blocked by unauth flood: %d %s", rec.Code, rec.Body)
	}
	if rec := fresh.do(t, call{method: "GET", path: "/v1/snapshot", bearer: fresh.browser, remote: "192.0.2.99:1"}); rec.Code != 200 {
		t.Fatalf("authenticated browser blocked by unauth flood: %d %s", rec.Code, rec.Body)
	}
}
