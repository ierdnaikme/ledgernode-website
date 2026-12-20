package tailnet

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
)

const (
	policyPath   = "/api/v2/tailnet/-/acl"
	devicesPath  = "/api/v2/tailnet/-/devices"
	authKeysPath = "/api/v2/tailnet/-/keys"
	devicePath   = "/api/v2/device/"
	huJSONType   = "application/hujson"
	jsonType     = "application/json"
)

func (c *apiClient) GetPolicy(ctx context.Context) (PolicyFile, error) {
	content, header, status, err := c.call(ctx, http.MethodGet, policyPath, nil, huJSONType, "")
	if err != nil {
		return PolicyFile{}, err
	}
	if status < 200 || status >= 300 {
		return PolicyFile{}, operationError(status, false, false)
	}
	etag := strings.TrimSpace(header.Get("ETag"))
	if len(bytes.TrimSpace(content)) == 0 || etag == "" || len(etag) > 512 {
		return PolicyFile{}, ErrMalformedResponse
	}

	return PolicyFile{HuJSON: append([]byte(nil), content...), ETag: etag}, nil
}

func (c *apiClient) ValidatePolicy(ctx context.Context, policy []byte) error {
	if len(bytes.TrimSpace(policy)) == 0 || int64(len(policy)) > c.maxResponseBytes {
		return ErrValidationRejected
	}
	content, _, status, err := c.call(
		ctx, http.MethodPost, policyPath+"/validate", policy, jsonType, huJSONType,
	)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return operationError(status, true, false)
	}
	trimmed := bytes.TrimSpace(content)
	if len(trimmed) == 0 {
		return nil
	}
	var result map[string]json.RawMessage
	if json.Unmarshal(trimmed, &result) != nil || len(result) != 0 {
		return ErrValidationRejected
	}
	return nil
}

func (c *apiClient) SetPolicy(ctx context.Context, policy []byte, etag string) error {
	if len(bytes.TrimSpace(policy)) == 0 || int64(len(policy)) > c.maxResponseBytes {
		return ErrValidationRejected
	}
	etag = strings.TrimSpace(etag)
	if etag == "" || len(etag) > 512 || strings.ContainsAny(etag, "\r\n") {
		return ErrETagConflict
	}
	_, _, status, err := c.callWithHeaders(
		ctx, http.MethodPost, policyPath, policy, jsonType, huJSONType,
		map[string]string{"If-Match": etag},
	)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return operationError(status, false, true)
	}
	return nil
}

func (c *apiClient) ListDevices(ctx context.Context) ([]Device, error) {
	content, _, status, err := c.call(ctx, http.MethodGet, devicesPath, nil, jsonType, "")
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, operationError(status, false, false)
	}
	var envelope struct {
		Devices json.RawMessage `json:"devices"`
	}
	if err := json.Unmarshal(content, &envelope); err != nil || envelope.Devices == nil {
		return nil, ErrMalformedResponse
	}
	var devices []Device
	if err := json.Unmarshal(envelope.Devices, &devices); err != nil || len(devices) > maximumDevices {
		return nil, ErrMalformedResponse
	}
	for _, device := range devices {
		if err := device.validate(); err != nil {
			return nil, err
		}
	}
	return devices, nil
}

func (c *apiClient) CreateAuthKey(ctx context.Context) (string, error) {
	requestBody := createAuthKeyRequest{
		Capabilities: authKeyCapabilities{Devices: authKeyDevices{Create: authKeyCreate{
			Reusable:      false,
			Ephemeral:     false,
			Preauthorized: true,
			Tags:          []string{WebTag},
		}}},
		ExpirySeconds: 3600,
		Description:   "LedgerNode web one-off setup",
	}
	encoded, err := json.Marshal(requestBody)
	if err != nil {
		return "", ErrMalformedResponse
	}
	content, _, status, err := c.call(
		ctx, http.MethodPost, authKeysPath, encoded, jsonType, jsonType,
	)
	if err != nil {
		return "", err
	}
	if status < 200 || status >= 300 {
		return "", operationError(status, false, false)
	}
	var response struct {
		Key string `json:"key"`
	}
	if err := json.Unmarshal(content, &response); err != nil || len(response.Key) > 512 ||
		!strings.HasPrefix(response.Key, "tskey-auth-") || !validProviderText(response.Key, 512, false) {
		return "", ErrMalformedResponse
	}
	return response.Key, nil
}

// SetDeviceTags replaces a device's tags. Tagging a device the user owns turns it into a tagged
// node (no owner) without a new login; the tags must be owned in the policy.
func (c *apiClient) SetDeviceTags(ctx context.Context, nodeID string, tags []string) error {
	if !validNodeID(nodeID) || len(tags) == 0 || len(tags) > maximumDeviceTags {
		return ErrInvalidSelection
	}
	for _, tag := range tags {
		if !validProviderText(tag, maximumTagLength, false) || !strings.HasPrefix(tag, "tag:") {
			return ErrInvalidSelection
		}
	}
	encoded, err := json.Marshal(setDeviceTagsRequest{Tags: tags})
	if err != nil {
		return ErrMalformedResponse
	}
	_, _, status, err := c.call(
		ctx, http.MethodPost, devicePath+nodeID+"/tags", encoded, jsonType, jsonType,
	)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return operationError(status, false, false)
	}
	return nil
}

// DisableKeyExpiry disables node key expiry on a device. Changing tags on an existing node through
// the API can leave its previous key expiry setting intact, so callers that tag an existing
// untagged device call this explicitly.
func (c *apiClient) DisableKeyExpiry(ctx context.Context, nodeID string) error {
	if !validNodeID(nodeID) {
		return ErrInvalidSelection
	}
	encoded, err := json.Marshal(setDeviceKeyRequest{KeyExpiryDisabled: true})
	if err != nil {
		return ErrMalformedResponse
	}
	_, _, status, err := c.call(
		ctx, http.MethodPost, devicePath+nodeID+"/key", encoded, jsonType, jsonType,
	)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return operationError(status, false, false)
	}
	return nil
}
