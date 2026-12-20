package tailnet

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	DefaultBaseURL          = "https://api.tailscale.com"
	DefaultMaxResponseBytes = 8 << 20
	defaultRequestTimeout   = 30 * time.Second
	maximumResponseBytes    = 64 << 20
	userAgent               = "ln-web"
)

var errRedirectOrigin = errors.New("redirect left the configured Tailscale origin")

// Client is the external boundary consumed by the tailnet setup flow and replaced by a fake in
// command-level tests.
type Client interface {
	GetPolicy(context.Context) (PolicyFile, error)
	ValidatePolicy(context.Context, []byte) error
	SetPolicy(context.Context, []byte, string) error
	ListDevices(context.Context) ([]Device, error)
	CreateAuthKey(context.Context) (string, error)
	SetDeviceTags(ctx context.Context, nodeID string, tags []string) error
	DisableKeyExpiry(ctx context.Context, nodeID string) error
}

type ClientConfig struct {
	BaseURL          string
	HTTPClient       *http.Client
	MaxResponseBytes int64
}

type apiClient struct {
	baseURL          string
	origin           string
	httpClient       *http.Client
	accessToken      string
	maxResponseBytes int64
}

var _ Client = (*apiClient)(nil)

func NewClient(accessToken string, config ClientConfig) (Client, error) {
	if !validAccessToken(accessToken) {
		return nil, ErrAccessToken
	}
	if config.BaseURL == "" {
		config.BaseURL = DefaultBaseURL
	}
	baseURL, origin, err := normalizeBaseURL(config.BaseURL)
	if err != nil {
		return nil, err
	}
	if config.MaxResponseBytes == 0 {
		config.MaxResponseBytes = DefaultMaxResponseBytes
	}
	if config.MaxResponseBytes < 1 || config.MaxResponseBytes > maximumResponseBytes {
		return nil, ErrConfiguration
	}
	if config.HTTPClient == nil {
		config.HTTPClient = &http.Client{Timeout: defaultRequestTimeout}
	}

	httpClient := *config.HTTPClient
	if httpClient.Timeout <= 0 {
		httpClient.Timeout = defaultRequestTimeout
	}
	configuredRedirectPolicy := httpClient.CheckRedirect
	httpClient.CheckRedirect = func(request *http.Request, via []*http.Request) error {
		redirectOrigin, originErr := requestOrigin(request.URL)
		if originErr != nil || redirectOrigin != origin {
			return errRedirectOrigin
		}
		if configuredRedirectPolicy != nil {
			if err := configuredRedirectPolicy(request, via); err != nil {
				return err
			}
			redirectOrigin, originErr = requestOrigin(request.URL)
			if originErr != nil || redirectOrigin != origin {
				return errRedirectOrigin
			}
			return nil
		}
		if len(via) >= 10 {
			return ErrNetwork
		}
		return nil
	}

	return &apiClient{
		baseURL:          baseURL,
		origin:           origin,
		httpClient:       &httpClient,
		accessToken:      accessToken,
		maxResponseBytes: config.MaxResponseBytes,
	}, nil
}

func validAccessToken(token string) bool {
	return strings.HasPrefix(token, "tskey-api-") && len(token) <= 4096 && strings.TrimSpace(token) == token &&
		!strings.ContainsAny(token, "\r\n")
}

func normalizeBaseURL(value string) (string, string, error) {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" || parsed.User != nil ||
		(parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.RawQuery != "" ||
		parsed.Fragment != "" || (parsed.Path != "" && parsed.Path != "/") {
		return "", "", ErrConfiguration
	}
	origin, err := requestOrigin(parsed)
	if err != nil {
		return "", "", ErrConfiguration
	}
	return strings.TrimSuffix(value, "/"), origin, nil
}

func requestOrigin(target *url.URL) (string, error) {
	if target == nil || target.Host == "" || (target.Scheme != "https" && target.Scheme != "http") {
		return "", ErrConfiguration
	}
	return target.Scheme + "://" + target.Host, nil
}

func (c *apiClient) call(
	ctx context.Context,
	method, path string,
	body []byte,
	accept, contentType string,
) ([]byte, http.Header, int, error) {
	return c.callWithHeaders(ctx, method, path, body, accept, contentType, nil)
}

func (c *apiClient) callWithHeaders(
	ctx context.Context,
	method, path string,
	body []byte,
	accept, contentType string,
	headers map[string]string,
) ([]byte, http.Header, int, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	request, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
	if err != nil {
		return nil, nil, 0, ErrNetwork
	}
	requestOrigin, err := requestOrigin(request.URL)
	if err != nil || requestOrigin != c.origin {
		return nil, nil, 0, ErrConfiguration
	}
	// Match Tailscale's official API client: API access tokens are the HTTP Basic username and
	// the password is empty. This avoids relying on endpoint-specific Bearer compatibility.
	request.SetBasicAuth(c.accessToken, "")
	request.Header.Set("User-Agent", userAgent)
	if accept != "" {
		request.Header.Set("Accept", accept)
	}
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}

	response, err := c.httpClient.Do(request) //nolint:gosec // URL origin is verified above.
	if err != nil {
		if errors.Is(err, errRedirectOrigin) {
			return nil, nil, 0, ErrMalformedResponse
		}
		return nil, nil, 0, ErrNetwork
	}
	defer func() { _ = response.Body.Close() }()
	content, err := io.ReadAll(io.LimitReader(response.Body, c.maxResponseBytes+1))
	if err != nil {
		return nil, nil, 0, ErrNetwork
	}
	if int64(len(content)) > c.maxResponseBytes {
		return nil, nil, 0, ErrResponseTooLarge
	}

	return content, response.Header.Clone(), response.StatusCode, nil
}

func operationError(status int, validation, settingPolicy bool) error {
	switch status {
	case http.StatusUnauthorized:
		return ErrAuthentication
	case http.StatusForbidden:
		return ErrAuthorization
	case http.StatusPreconditionFailed, http.StatusConflict:
		if settingPolicy {
			return ErrETagConflict
		}
	}
	if validation && (status == http.StatusBadRequest || status == http.StatusUnprocessableEntity) {
		return ErrValidationRejected
	}
	return ErrAPI
}
