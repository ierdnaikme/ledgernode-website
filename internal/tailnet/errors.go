// Package tailnet provides the bounded, one-shot Tailscale API boundary used by lnweb tailnet-setup.
// It is adapted from ln-connector's internal/tailnet and only ever adds to the tailnet policy.
// It never logs or persists API access tokens, auth keys, policies, or device responses.
package tailnet

import "errors"

var (
	// Operation-specific failures callers can handle without inspecting provider response bodies.
	ErrAccessToken        = errors.New("tailscale API access token must start with tskey-api-")
	ErrAuthentication     = errors.New("tailscale API access token was rejected (expired, revoked, or invalid)")
	ErrAuthorization      = errors.New("tailscale API access token lacks permission for this operation")
	ErrETagConflict       = errors.New("tailscale policy changed concurrently")
	ErrValidationRejected = errors.New("tailscale rejected the policy")

	// Coarse boundary failures never include remote response content or credentials.
	ErrConfiguration     = errors.New("tailscale API client configuration is invalid")
	ErrNetwork           = errors.New("tailscale API could not be reached")
	ErrResponseTooLarge  = errors.New("tailscale API response exceeded the size cap")
	ErrMalformedResponse = errors.New("tailscale API returned an unusable response")
	ErrAPI               = errors.New("tailscale API request failed")

	// Policy construction failures are intentionally coarse and never include policy contents.
	ErrInvalidPolicy    = errors.New("tailscale policy is invalid")
	ErrInvalidSelection = errors.New("tailscale device selection is invalid")
	ErrStaleAlias       = errors.New("a ledgernode host alias in the policy names no current device")
	ErrAliasConflict    = errors.New("a ledgernode host alias in the policy already points elsewhere")
	ErrDeniedByTest     = errors.New("a test in the policy says that a selected device cannot reach ln-web")
)
