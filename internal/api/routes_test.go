package api_test

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/api"
	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/pairing"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

func TestStatus(t *testing.T) {
	database, err := store.Open(t.Context(), t.TempDir(), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = database.Close() }()
	handler, err := httpx.New(httpx.Config{Assets: fstest.MapFS{}, Routes: api.Routes(api.Deps{Backend: database, Sessions: pairing.New(nil)}), Auth: database})
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		request := httptest.NewRequestWithContext(t.Context(), method, "/v1/status", nil)
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != 200 || recorder.Header().Get("Content-Security-Policy") != httpx.ContentSecurityPolicy ||
			recorder.Header().Get("Content-Type") != "application/json" {
			t.Fatalf("%s: %d %v", method, recorder.Code, recorder.Header())
		}
		if method == http.MethodGet && recorder.Body.String() != `{"state":"unclaimed"}` {
			t.Fatalf("body = %q", recorder.Body)
		}
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), "POST", "/v1/status", nil))
	if recorder.Code != 405 || recorder.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("POST: %d %v", recorder.Code, recorder.Header())
	}
}
