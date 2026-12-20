// Package webpair implements spec/web-pair.md: the claim and pairing payloads, their strict
// parsing with the spec's error codes, the canonical encodings and the confirmation MAC.
package webpair

import (
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// The fixed identifiers and codes of web-pair v1.
const (
	Version       = 1
	ProtocolClaim = "ln-web-claim"
	ProtocolPair  = "ln-web-pair"
	MaxPayload    = 16 * 1024

	CodeMalformed      = "payload.malformed"
	CodeUnsupported    = "payload.unsupported"
	CodeBadOrigin      = "payload.bad_origin"
	CodeBadKey         = "payload.bad_key"
	CodeBadLabel       = "payload.bad_label"
	CodeBadID          = "payload.bad_id"
	CodeBadSecret      = "payload.bad_secret" //nolint:gosec // an error code, not a credential
	CodeBadToken       = "payload.bad_token"  //nolint:gosec // an error code, not a credential
	CodeBadMAC         = "payload.bad_mac"
	CodeOriginMismatch = "pair.origin_mismatch"
	CodeMACMismatch    = "pair.mac_mismatch"
)

// Options are the parse switches.
type Options struct {
	// AllowLoopbackOrigin accepts the test-tool origins (http://localhost:<port> and
	// http://127.0.0.1:<port>). The app never sets it.
	AllowLoopbackOrigin bool
}

// ClaimQR is the claim QR text. Fields hold canonical text.
type ClaimQR struct {
	Origin     string
	SetupToken string
}

// ClaimRequest is the body of POST /v1/claim.
type ClaimRequest struct {
	PhoneInboxPublicKey   string
	PhoneSigningPublicKey string
	SetupToken            string
}

// PairStartRequest is the body of POST /v1/pair/start.
type PairStartRequest struct {
	BrowserLabel              string
	BrowserRecipientPublicKey string
	BrowserSigningPublicKey   string
}

// PairingQR is the pairing QR text.
type PairingQR struct {
	BrowserDeviceID           string
	BrowserLabel              string
	BrowserRecipientPublicKey string
	BrowserSigningPublicKey   string
	Origin                    string
	PairingID                 string
	PairingSecret             string
}

// PhonePayload is the phone's payload in a pairing.
type PhonePayload struct {
	InstallationID        string
	PhoneDeviceID         string
	PhoneInboxPublicKey   string
	PhoneSigningPublicKey string
}

// CompleteRequest is the body of POST /v1/pair/{id}/complete.
type CompleteRequest struct {
	ConfirmationMAC string
	Phone           PhonePayload
}

// Status states of GET /v1/pair/{id}/status.
const (
	StateWaiting   = "waiting"
	StateCompleted = "completed"
	StateCancelled = "cancelled"
)

// StatusAnswer is the body of GET /v1/pair/{id}/status. MAC and Phone are set only when completed.
type StatusAnswer struct {
	State           string
	ConfirmationMAC string
	Phone           PhonePayload
}

// object is a parsed, shape-checked payload: members are known, strings are strings and integers are
// integers. Values are not yet checked.
type object struct {
	v    specenc.Value
	strs map[string]string
	ints map[string]int64
}

func fail(code, format string, args ...any) error { return specenc.Errorf(code, format, args...) }

// shape parses data under the strict rules and checks the exact member set and the member types.
func shape(data []byte, strs, ints []string) (*object, error) {
	if len(data) > MaxPayload {
		return nil, fail(CodeMalformed, "payload too large")
	}
	v, err := specenc.ParseJSON(data)
	if err != nil || v.Kind != specenc.Object || v.HasDuplicates() {
		return nil, fail(CodeMalformed, "not one strict JSON object")
	}

	return shapeValue(v, strs, ints)
}

func shapeValue(v specenc.Value, strs, ints []string) (*object, error) {
	if v.Kind != specenc.Object || v.HasDuplicates() {
		return nil, fail(CodeMalformed, "not one strict JSON object")
	}
	names := append(append([]string{}, strs...), ints...)
	if !v.HasExactly(names...) {
		return nil, fail(CodeMalformed, "wrong member set")
	}
	o := &object{v: v, strs: map[string]string{}, ints: map[string]int64{}}
	for _, n := range strs {
		m, _ := v.Get(n)
		if m.Kind != specenc.String {
			return nil, fail(CodeMalformed, "%s is not a string", n)
		}
		o.strs[n] = m.Str
	}
	for _, n := range ints {
		m, _ := v.Get(n)
		i, ok := m.Int()
		if !ok {
			return nil, fail(CodeMalformed, "%s is not an integer", n)
		}
		o.ints[n] = i
	}

	return o, nil
}

// identify checks v and protocol, which come after the shape and before the members.
func (o *object) identify(protocol string) error {
	if o.ints["v"] != Version || o.strs["protocol"] != protocol {
		return fail(CodeUnsupported, "unsupported v or protocol")
	}

	return nil
}

func checkKey(o *object, name string) error {
	b, ok := specenc.DecodeB64(o.strs[name], 65)
	if !ok {
		return fail(CodeBadKey, "%s: not canonical base64url of 65 bytes", name)
	}
	if _, ok := specenc.ParseP256PublicKey(b); !ok {
		return fail(CodeBadKey, "%s: not a P-256 point", name)
	}

	return nil
}

func checkUUID(o *object, name string) error {
	if !specenc.ValidUUID(o.strs[name]) {
		return fail(CodeBadID, "%s: not a lowercase UUID", name)
	}

	return nil
}

func checkB32(o *object, name, code string) error {
	if _, ok := specenc.DecodeB64(o.strs[name], 32); !ok {
		return fail(code, "%s: not canonical base64url of 32 bytes", name)
	}

	return nil
}

func checkOrigin(o *object, opt Options) error {
	if !specenc.ValidOrigin(o.strs["origin"], opt.AllowLoopbackOrigin) {
		return fail(CodeBadOrigin, "origin")
	}

	return nil
}

func checkLabel(o *object, name string) error {
	if !specenc.ValidLabel(o.strs[name]) {
		return fail(CodeBadLabel, "%s", name)
	}

	return nil
}

// firstError returns the first non-nil error of the checks, run in order.
func firstError(checks ...func() error) error {
	for _, c := range checks {
		if err := c(); err != nil {
			return err
		}
	}

	return nil
}

// ParseClaimQR parses the claim QR text.
func ParseClaimQR(data []byte, opt Options) (*ClaimQR, error) {
	o, err := shape(data, []string{"origin", "protocol", "setup_token"}, []string{"v"})
	if err != nil {
		return nil, err
	}
	if err := firstError(
		func() error { return o.identify(ProtocolClaim) },
		func() error { return checkOrigin(o, opt) },
		func() error { return checkB32(o, "setup_token", CodeBadToken) },
	); err != nil {
		return nil, err
	}

	return &ClaimQR{Origin: o.strs["origin"], SetupToken: o.strs["setup_token"]}, nil
}

// ParseClaimRequest parses the body of POST /v1/claim.
func ParseClaimRequest(data []byte) (*ClaimRequest, error) {
	o, err := shape(data,
		[]string{"phone_inbox_public_key", "phone_signing_public_key", "protocol", "setup_token"}, []string{"v"})
	if err != nil {
		return nil, err
	}
	if err := firstError(
		func() error { return o.identify(ProtocolClaim) },
		func() error { return checkKey(o, "phone_inbox_public_key") },
		func() error { return checkKey(o, "phone_signing_public_key") },
		func() error { return checkB32(o, "setup_token", CodeBadToken) },
	); err != nil {
		return nil, err
	}

	return &ClaimRequest{
		PhoneInboxPublicKey: o.strs["phone_inbox_public_key"], PhoneSigningPublicKey: o.strs["phone_signing_public_key"],
		SetupToken: o.strs["setup_token"],
	}, nil
}

// ParsePairStartRequest parses the body of POST /v1/pair/start.
func ParsePairStartRequest(data []byte) (*PairStartRequest, error) {
	o, err := shape(data, []string{
		"browser_label", "browser_recipient_public_key", "browser_signing_public_key", "protocol",
	}, []string{"v"})
	if err != nil {
		return nil, err
	}
	if err := firstError(
		func() error { return o.identify(ProtocolPair) },
		func() error { return checkLabel(o, "browser_label") },
		func() error { return checkKey(o, "browser_recipient_public_key") },
		func() error { return checkKey(o, "browser_signing_public_key") },
	); err != nil {
		return nil, err
	}

	return &PairStartRequest{
		BrowserLabel: o.strs["browser_label"], BrowserRecipientPublicKey: o.strs["browser_recipient_public_key"],
		BrowserSigningPublicKey: o.strs["browser_signing_public_key"],
	}, nil
}

// ParsePairingQR parses the pairing QR text.
func ParsePairingQR(data []byte, opt Options) (*PairingQR, error) {
	o, err := shape(data, []string{
		"browser_device_id", "browser_label", "browser_recipient_public_key", "browser_signing_public_key",
		"origin", "pairing_id", "pairing_secret", "protocol",
	}, []string{"v"})
	if err != nil {
		return nil, err
	}
	if err := firstError(
		func() error { return o.identify(ProtocolPair) },
		func() error { return checkUUID(o, "browser_device_id") },
		func() error { return checkLabel(o, "browser_label") },
		func() error { return checkKey(o, "browser_recipient_public_key") },
		func() error { return checkKey(o, "browser_signing_public_key") },
		func() error { return checkOrigin(o, opt) },
		func() error { return checkB32(o, "pairing_id", CodeBadID) },
		func() error { return checkB32(o, "pairing_secret", CodeBadSecret) },
	); err != nil {
		return nil, err
	}

	return &PairingQR{
		BrowserDeviceID: o.strs["browser_device_id"], BrowserLabel: o.strs["browser_label"],
		BrowserRecipientPublicKey: o.strs["browser_recipient_public_key"],
		BrowserSigningPublicKey:   o.strs["browser_signing_public_key"], Origin: o.strs["origin"],
		PairingID: o.strs["pairing_id"], PairingSecret: o.strs["pairing_secret"],
	}, nil
}

var phoneStrings = []string{
	"installation_id", "phone_device_id", "phone_inbox_public_key", "phone_signing_public_key", "protocol",
}

func parsePhone(o *object) (*PhonePayload, error) {
	if err := firstError(
		func() error { return o.identify(ProtocolPair) },
		func() error { return checkUUID(o, "installation_id") },
		func() error { return checkUUID(o, "phone_device_id") },
		func() error { return checkKey(o, "phone_inbox_public_key") },
		func() error { return checkKey(o, "phone_signing_public_key") },
	); err != nil {
		return nil, err
	}

	return &PhonePayload{
		InstallationID: o.strs["installation_id"], PhoneDeviceID: o.strs["phone_device_id"],
		PhoneInboxPublicKey: o.strs["phone_inbox_public_key"], PhoneSigningPublicKey: o.strs["phone_signing_public_key"],
	}, nil
}

// ParsePhonePayload parses the phone payload on its own.
func ParsePhonePayload(data []byte) (*PhonePayload, error) {
	o, err := shape(data, phoneStrings, []string{"v"})
	if err != nil {
		return nil, err
	}

	return parsePhone(o)
}

// ParseCompleteRequest parses the body of POST /v1/pair/{id}/complete. Member checks run in
// alphabetical order: confirmation_mac, then phone.
func ParseCompleteRequest(data []byte) (*CompleteRequest, error) {
	v, err := parseStrictObject(data)
	if err != nil {
		return nil, err
	}
	if !v.HasExactly("confirmation_mac", "phone") {
		return nil, fail(CodeMalformed, "wrong member set")
	}

	return completeFrom(v)
}

func parseStrictObject(data []byte) (specenc.Value, error) {
	if len(data) > MaxPayload {
		return specenc.Value{}, fail(CodeMalformed, "payload too large")
	}
	v, err := specenc.ParseJSON(data)
	if err != nil || v.Kind != specenc.Object || v.HasDuplicates() {
		return specenc.Value{}, fail(CodeMalformed, "not one strict JSON object")
	}

	return v, nil
}

// completeFrom reads confirmation_mac and phone from an object that has them. The phone's shape is
// checked before the outer members, so a malformed phone is payload.malformed.
func completeFrom(v specenc.Value) (*CompleteRequest, error) {
	mac, _ := v.Get("confirmation_mac")
	if mac.Kind != specenc.String {
		return nil, fail(CodeMalformed, "confirmation_mac is not a string")
	}
	m, _ := v.Get("phone")
	phone, err := shapeValue(m, phoneStrings, []string{"v"})
	if err != nil {
		return nil, err
	}
	if _, ok := specenc.DecodeB64(mac.Str, 32); !ok {
		return nil, fail(CodeBadMAC, "confirmation_mac: not canonical base64url of 32 bytes")
	}
	p, err := parsePhone(phone)
	if err != nil {
		return nil, err
	}

	return &CompleteRequest{ConfirmationMAC: mac.Str, Phone: *p}, nil
}

// ParseStatusAnswer parses the body of GET /v1/pair/{id}/status, which the browser validates.
func ParseStatusAnswer(data []byte) (*StatusAnswer, error) {
	v, err := parseStrictObject(data)
	if err != nil {
		return nil, err
	}
	state, _ := v.Get("state")
	if state.Kind != specenc.String {
		return nil, fail(CodeMalformed, "state is not a string")
	}
	switch state.Str {
	case StateWaiting, StateCancelled:
		if !v.HasExactly("state") {
			return nil, fail(CodeMalformed, "wrong member set")
		}

		return &StatusAnswer{State: state.Str}, nil
	case StateCompleted:
		if !v.HasExactly("confirmation_mac", "phone", "state") {
			return nil, fail(CodeMalformed, "wrong member set")
		}
		req, err := completeFrom(v)
		if err != nil {
			return nil, err
		}

		return &StatusAnswer{State: state.Str, ConfirmationMAC: req.ConfirmationMAC, Phone: req.Phone}, nil
	default:
		return nil, fail(CodeMalformed, "unknown state")
	}
}
