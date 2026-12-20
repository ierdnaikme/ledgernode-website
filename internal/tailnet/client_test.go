package tailnet

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGetAndSetPolicyRoundTripBasicAuthAndETag(t *testing.T) {
	t.Parallel()
	const token = "tskey-api-test-token" //nolint:gosec // Deliberate non-secret API-key fixture.
	const etag = `"policy-version-1"`
	const policy = "{\n  // preserved\n  \"grants\": [],\n}\n"
	requests := 0
	client := newTestClient(t, token, 0, func(writer http.ResponseWriter, request *http.Request) {
		requests++
		if request.URL.Path != policyPath {
			t.Errorf("path = %q", request.URL.Path)
		}
		username, password, ok := request.BasicAuth()
		if !ok || username != token || password != "" {
			t.Errorf("basic auth = (%q, %q, %t)", username, password, ok)
		}
		switch request.Method {
		case http.MethodGet:
			if request.Header.Get("Accept") != huJSONType {
				t.Errorf("accept = %q", request.Header.Get("Accept"))
			}
			writer.Header().Set("ETag", etag)
			_, _ = writer.Write([]byte(policy))
		case http.MethodPost:
			if request.Header.Get("If-Match") != etag {
				t.Errorf("If-Match = %q", request.Header.Get("If-Match"))
			}
			if request.Header.Get("Content-Type") != huJSONType {
				t.Errorf("content type = %q", request.Header.Get("Content-Type"))
			}
		default:
			t.Errorf("method = %q", request.Method)
		}
	})

	got, err := client.GetPolicy(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if string(got.HuJSON) != policy || got.ETag != etag {
		t.Fatalf("policy = %q, etag = %q", got.HuJSON, got.ETag)
	}
	if err := client.SetPolicy(t.Context(), got.HuJSON, got.ETag); err != nil {
		t.Fatal(err)
	}
	if requests != 2 {
		t.Fatalf("requests = %d", requests)
	}
}

func TestSetPolicyMapsIfMatchConflict(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-conflict", 0, func(writer http.ResponseWriter, request *http.Request) {
		if request.Header.Get("If-Match") != `"old"` {
			t.Errorf("If-Match = %q", request.Header.Get("If-Match"))
		}
		writer.WriteHeader(http.StatusPreconditionFailed)
	})
	if err := client.SetPolicy(t.Context(), []byte(`{"grants":[]}`), `"old"`); !errors.Is(err, ErrETagConflict) {
		t.Fatalf("conflict error = %v", err)
	}
}

func TestOversizedResponseIsRejected(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-bounded", 32, func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("ETag", `"large"`)
		_, _ = writer.Write([]byte(strings.Repeat("x", 33)))
	})
	if _, err := client.GetPolicy(t.Context()); !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("oversized response error = %v", err)
	}
}

func TestErrorsNeverContainAccessToken(t *testing.T) {
	t.Parallel()
	const token = "tskey-api-must-never-escape" //nolint:gosec // Deliberate log-redaction fixture.
	tests := []struct {
		name   string
		status int
		call   func(Client) error
		want   error
	}{
		{
			name: "authentication", status: http.StatusUnauthorized, want: ErrAuthentication,
			call: func(client Client) error { _, err := client.ListDevices(context.Background()); return err },
		},
		{
			name: "authorization", status: http.StatusForbidden, want: ErrAuthorization,
			call: func(client Client) error { _, err := client.ListDevices(context.Background()); return err },
		},
		{
			name: "validation", status: http.StatusBadRequest, want: ErrValidationRejected,
			call: func(client Client) error {
				return client.ValidatePolicy(context.Background(), []byte(`{"grants":[]}`))
			},
		},
		{
			name: "etag", status: http.StatusConflict, want: ErrETagConflict,
			call: func(client Client) error {
				return client.SetPolicy(context.Background(), []byte(`{"grants":[]}`), `"old"`)
			},
		},
	}
	for _, test := range tests {
		test := test
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			client := newTestClient(t, token, 0, func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(test.status)
				_, _ = writer.Write([]byte(`{"message":"` + token + `"}`))
			})
			err := test.call(client)
			if !errors.Is(err, test.want) {
				t.Fatalf("error = %v, want %v", err, test.want)
			}
			if strings.Contains(err.Error(), token) {
				t.Fatalf("error exposed access token: %v", err)
			}
		})
	}
}

func TestInvalidConfigurationDoesNotExposeToken(t *testing.T) {
	t.Parallel()
	const token = "tskey-api-invalid-config" //nolint:gosec // Deliberate non-secret API-key fixture.
	_, err := NewClient(token, ClientConfig{BaseURL: "not a URL"})
	if !errors.Is(err, ErrConfiguration) || strings.Contains(err.Error(), token) {
		t.Fatalf("configuration error = %v", err)
	}
	if _, err := NewClient("", ClientConfig{}); !errors.Is(err, ErrAccessToken) {
		t.Fatalf("empty token error = %v", err)
	}
	if _, err := NewClient("tskey-auth-not-an-api-token", ClientConfig{}); !errors.Is(err, ErrAccessToken) {
		t.Fatalf("wrong token type error = %v", err)
	}
}

func newTestClient(
	t testing.TB,
	token string,
	maximum int64,
	handler http.HandlerFunc,
) Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := NewClient(token, ClientConfig{
		BaseURL:          server.URL,
		HTTPClient:       server.Client(),
		MaxResponseBytes: maximum,
	})
	if err != nil {
		t.Fatal(err)
	}
	return client
}
