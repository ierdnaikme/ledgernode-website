package httpx

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Kind is the kind of token a request presents. A route lists the kinds it accepts as a bit set.
type Kind uint8

// The token kinds (spec/api.md, "Authorization").
const (
	// KindPhone is the claimed phone's token.
	KindPhone Kind = 1 << iota
	// KindBrowser is an active browser's token.
	KindBrowser
	// KindPending is the token of a browser whose pairing session is still waiting. It is valid
	// only on its own session's status and cancel routes; the router cannot know the session, so
	// those two handlers (M14) compare Principal.PairingID with the path.
	KindPending
)

// Principal is the caller a valid token identifies.
type Principal struct {
	Kind Kind
	// DeviceID is the phone's or the browser's device ID. For a pending browser it is the device
	// ID minted at pair start.
	DeviceID string
	// PairingID is set for KindPending only.
	PairingID string
}

// Authenticator looks a token up by the SHA-256 of its 32 raw bytes (spec/api.md: the server stores
// only the hash). M12's store implements it, and M14 adds the in-memory pending sessions.
//
// It returns ErrUnknownToken for a hash it does not hold and ErrDeviceRevoked for a revoked
// browser's token. Any other error is a failure of the lookup and answers 500.
type Authenticator interface {
	Authenticate(ctx context.Context, tokenSHA256 [sha256.Size]byte) (Principal, error)
}

// The two lookup outcomes that are not a Principal.
var (
	ErrUnknownToken  = errors.New("httpx: unknown token")
	ErrDeviceRevoked = errors.New("httpx: device revoked")
)

type principalKey struct{}

// PrincipalFrom returns the authenticated caller of a route that declares an Auth set.
func PrincipalFrom(ctx context.Context) (Principal, bool) {
	principal, ok := ctx.Value(principalKey{}).(Principal)

	return principal, ok
}

// authenticate applies the failure order of spec/api.md: 401 unauthorized (no header, or a
// malformed one), 401 unknown_device, 401 device_revoked, then 403 forbidden for a valid token of
// the wrong kind. Duplicate Authorization headers were refused before this.
func authenticate(request *http.Request, auth Authenticator, allowed Kind) (*http.Request, *Error) {
	hash, ok := TokenSHA256(request)
	if !ok {
		return nil, NewError(CodeUnauthorized)
	}
	principal, err := auth.Authenticate(request.Context(), hash)
	switch {
	case errors.Is(err, ErrUnknownToken):
		return nil, NewError(CodeUnknownDevice)
	case errors.Is(err, ErrDeviceRevoked):
		return nil, NewError(CodeDeviceRevoked)
	case err != nil:
		return nil, NewError(CodeInternal)
	case principal.Kind&allowed == 0:
		return nil, NewError(CodeForbidden)
	}

	return request.WithContext(context.WithValue(request.Context(), principalKey{}, principal)), nil
}

// TokenSHA256 returns the SHA-256 of the 32 raw bytes of the request's bearer token, or false when
// there is not exactly one well-formed Authorization: Bearer header. A long-lived handler uses it
// to authenticate its token again.
func TokenSHA256(request *http.Request) ([sha256.Size]byte, bool) {
	values := request.Header.Values("Authorization")
	if len(values) != 1 {
		return [sha256.Size]byte{}, false
	}
	scheme, token, found := strings.Cut(values[0], " ")
	if !found || !strings.EqualFold(scheme, "Bearer") {
		return [sha256.Size]byte{}, false
	}
	raw, ok := specenc.DecodeB64(token, 32)
	if !ok {
		return [sha256.Size]byte{}, false
	}

	return sha256.Sum256(raw), true
}
