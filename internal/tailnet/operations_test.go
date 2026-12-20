package tailnet

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

func TestValidatePolicyUsesHuJSONAndAcceptsDocumentedSuccessResponses(t *testing.T) {
	t.Parallel()
	const policy = "{\n  // comment\n  \"grants\": [],\n}\n"
	client := newTestClient(t, "tskey-api-validate", 0, func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != policyPath+"/validate" {
			t.Errorf("request = %s %s", request.Method, request.URL.Path)
		}
		if request.Header.Get("Content-Type") != huJSONType {
			t.Errorf("content type = %q", request.Header.Get("Content-Type"))
		}
		content, err := io.ReadAll(request.Body)
		if err != nil {
			t.Error(err)
		} else if string(content) != policy {
			t.Errorf("body = %q", content)
		}
	})
	if err := client.ValidatePolicy(t.Context(), []byte(policy)); err != nil {
		t.Fatal(err)
	}

	emptyObject := newTestClient(t, "tskey-api-validate-object", 0, func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", jsonType)
		_, _ = writer.Write([]byte("{\n}\n"))
	})
	if err := emptyObject.ValidatePolicy(t.Context(), []byte(policy)); err != nil {
		t.Fatalf("documented empty-object success response: %v", err)
	}

	nonempty := newTestClient(t, "tskey-api-validate-body", 0, func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte(`{"message":"failed"}`))
	})
	if err := nonempty.ValidatePolicy(t.Context(), []byte(policy)); !errors.Is(err, ErrValidationRejected) {
		t.Fatalf("non-empty validation response error = %v", err)
	}
}

func TestListDevicesReturnsPickerFieldsAndTags(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-devices", 0, func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet || request.URL.Path != devicesPath {
			t.Errorf("request = %s %s", request.Method, request.URL.Path)
		}
		_, _ = writer.Write([]byte(`{"devices":[
			{"nodeId":"nAdmin1CNTRL","name":"admin.example.ts.net","os":"macOS","user":"admin@example.com",
			 "addresses":["100.64.0.1","fd7a:115c:a1e0::1"],"tags":[]},
			{"name":"service.example.ts.net","os":"linux","user":"",
			 "addresses":["100.64.0.2"],"tags":["tag:service"]}
		]}`))
	})
	devices, err := client.ListDevices(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 2 || devices[0].User != "admin@example.com" || devices[0].NodeID != "nAdmin1CNTRL" ||
		!reflect.DeepEqual(devices[0].Addresses, []string{"100.64.0.1", "fd7a:115c:a1e0::1"}) ||
		!reflect.DeepEqual(devices[1].Tags, []string{"tag:service"}) {
		t.Fatalf("devices = %+v", devices)
	}
}

func TestListDevicesRejectsMalformedAddresses(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-bad-device", 0, func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte(`{"devices":[{"name":"bad","os":"linux","user":"user@example.com",
			"addresses":["not-an-address"],"tags":[]}]}`))
	})
	if _, err := client.ListDevices(t.Context()); !errors.Is(err, ErrMalformedResponse) {
		t.Fatalf("malformed device error = %v", err)
	}
}

func TestCreateAuthKeyUsesOneOffTaggedContract(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-create-key", 0, func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != authKeysPath {
			t.Errorf("request = %s %s", request.Method, request.URL.Path)
		}
		if request.Header.Get("Content-Type") != jsonType {
			t.Errorf("content type = %q", request.Header.Get("Content-Type"))
		}
		var body createAuthKeyRequest
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		create := body.Capabilities.Devices.Create
		if create.Reusable || create.Ephemeral || !create.Preauthorized ||
			!reflect.DeepEqual(create.Tags, []string{"tag:ln-web"}) || body.ExpirySeconds != 3600 {
			t.Errorf("auth key request = %+v", body)
		}
		_, _ = writer.Write([]byte(`{"key":"tskey-auth-k-test-secret"}`))
	})
	key, err := client.CreateAuthKey(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if key != "tskey-auth-k-test-secret" {
		t.Fatalf("key = %q", key)
	}
}

func TestCreateAuthKeyNeverReturnsMalformedSecretInError(t *testing.T) {
	t.Parallel()
	const secret = "unexpected-secret"
	client := newTestClient(t, "tskey-api-key-response", 0, func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte(`{"key":"` + secret + `"}`))
	})
	_, err := client.CreateAuthKey(t.Context())
	if !errors.Is(err, ErrMalformedResponse) {
		t.Fatalf("malformed key error = %v", err)
	}
	if err != nil && strings.Contains(err.Error(), secret) {
		t.Fatal("auth key secret appeared in error")
	}
}

func TestListDevicesValidatesNodeIDAsProviderText(t *testing.T) {
	t.Parallel()
	// Unrelated devices with non-alphanumeric safe characters must not break ListDevices;
	// strict path-segment checks happen in SetDeviceTags and DisableKeyExpiry.
	client := newTestClient(t, "tskey-api-node-id-hyphen", 0, func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte(`{"devices":[{"nodeId":"n-other_1","name":"other.example.ts.net","os":"linux",
			"user":"user@example.com","addresses":["100.64.0.3"],"tags":[]}]}`))
	})
	devices, err := client.ListDevices(t.Context())
	if err != nil || len(devices) != 1 || devices[0].NodeID != "n-other_1" {
		t.Fatalf("devices = %+v, err = %v", devices, err)
	}

	control := newTestClient(t, "tskey-api-bad-node-id", 0, func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte(`{"devices":[{"nodeId":"n1\n2","name":"bad.example.ts.net","os":"linux",
			"user":"user@example.com","addresses":["100.64.0.3"],"tags":[]}]}`))
	})
	if _, err := control.ListDevices(t.Context()); !errors.Is(err, ErrMalformedResponse) {
		t.Fatalf("control-character node ID error = %v", err)
	}
}

func TestSetDeviceTagsPostsTheTags(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-tags", 0, func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/api/v2/device/nWeb1CNTRL/tags" {
			t.Errorf("request = %s %s", request.Method, request.URL.Path)
		}
		var body setDeviceTagsRequest
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			t.Error(err)
		} else if !reflect.DeepEqual(body.Tags, []string{"tag:other", "tag:ln-web"}) {
			t.Errorf("tags = %v", body.Tags)
		}
	})
	if err := client.SetDeviceTags(t.Context(), "nWeb1CNTRL", []string{"tag:other", "tag:ln-web"}); err != nil {
		t.Fatal(err)
	}

	forbidden := newTestClient(t, "tskey-api-tags-forbidden", 0, func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusForbidden)
	})
	if err := forbidden.SetDeviceTags(t.Context(), "nWeb1CNTRL", []string{"tag:ln-web"}); !errors.Is(err, ErrAuthorization) {
		t.Fatalf("forbidden error = %v", err)
	}
}

func TestSetDeviceTagsRefusesBadInputWithoutARequest(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-tags-bad", 0, func(_ http.ResponseWriter, request *http.Request) {
		t.Errorf("unexpected request %s %s", request.Method, request.URL.Path)
	})
	for _, test := range []struct {
		nodeID string
		tags   []string
	}{
		{"", []string{"tag:ln-web"}},
		{"n1/../keys", []string{"tag:ln-web"}},
		{"n-other_1", []string{"tag:ln-web"}},
		{"nWeb1CNTRL", nil},
		{"nWeb1CNTRL", []string{"ln-web"}},
	} {
		if err := client.SetDeviceTags(t.Context(), test.nodeID, test.tags); !errors.Is(err, ErrInvalidSelection) {
			t.Errorf("%q %v: error = %v", test.nodeID, test.tags, err)
		}
	}
}

func TestDisableKeyExpiryPostsKeyExpiryDisabled(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-key", 0, func(_ http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/api/v2/device/nWeb1CNTRL/key" {
			t.Errorf("request = %s %s", request.Method, request.URL.Path)
		}
		var body setDeviceKeyRequest
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			t.Error(err)
		} else if !body.KeyExpiryDisabled {
			t.Errorf("keyExpiryDisabled = %v", body.KeyExpiryDisabled)
		}
	})
	if err := client.DisableKeyExpiry(t.Context(), "nWeb1CNTRL"); err != nil {
		t.Fatal(err)
	}

	forbidden := newTestClient(t, "tskey-api-key-forbidden", 0, func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusForbidden)
	})
	if err := forbidden.DisableKeyExpiry(t.Context(), "nWeb1CNTRL"); !errors.Is(err, ErrAuthorization) {
		t.Fatalf("forbidden error = %v", err)
	}
}

func TestDisableKeyExpiryRefusesBadNodeIDWithoutARequest(t *testing.T) {
	t.Parallel()
	client := newTestClient(t, "tskey-api-key-bad", 0, func(_ http.ResponseWriter, request *http.Request) {
		t.Errorf("unexpected request %s %s", request.Method, request.URL.Path)
	})
	for _, nodeID := range []string{"", "n1/../keys", "n-other_1"} {
		if err := client.DisableKeyExpiry(t.Context(), nodeID); !errors.Is(err, ErrInvalidSelection) {
			t.Errorf("%q: error = %v", nodeID, err)
		}
	}
}
