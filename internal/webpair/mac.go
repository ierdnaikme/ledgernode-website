package webpair

import (
	"crypto/hmac"
	"crypto/sha256"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// MACDomain is the prefix of the confirmation MAC input.
const MACDomain = "LNWEB-PAIR-CONFIRM-v1"

const protocolText = "ln-web-pair"

// CanonicalBrowser is the framed browser fields, in the spec's order.
func CanonicalBrowser(q PairingQR) []byte {
	return specenc.FrameAll("1", protocolText, q.Origin, q.PairingID, q.BrowserDeviceID, q.BrowserLabel,
		q.BrowserRecipientPublicKey, q.BrowserSigningPublicKey)
}

// CanonicalPhone is the framed phone fields. The signing key comes before the inbox key, unlike
// the JSON member order.
func CanonicalPhone(p PhonePayload) []byte {
	return specenc.FrameAll("1", protocolText, p.InstallationID, p.PhoneDeviceID, p.PhoneSigningPublicKey,
		p.PhoneInboxPublicKey)
}

// MACInput is ASCII(MACDomain) || frame(canonical_browser) || frame(canonical_phone).
func MACInput(q PairingQR, p PhonePayload) []byte {
	return specenc.Concat([]byte(MACDomain), specenc.Frame(CanonicalBrowser(q)), specenc.Frame(CanonicalPhone(p)))
}

// ConfirmationMAC is HMAC-SHA256 under the raw pairing secret, written as canonical base64url. It
// returns ok = false if the pairing secret is not canonical base64url of 32 bytes.
func ConfirmationMAC(q PairingQR, p PhonePayload) (string, bool) {
	secret, ok := specenc.DecodeB64(q.PairingSecret, 32)
	if !ok {
		return "", false
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(MACInput(q, p))

	return specenc.EncodeB64(mac.Sum(nil)), true
}

// VerifyMAC checks a well-formed confirmation MAC in constant time. A mismatch is
// pair.mac_mismatch; a malformed MAC is payload.bad_mac.
func VerifyMAC(q PairingQR, p PhonePayload, confirmationMAC string) error {
	got, ok := specenc.DecodeB64(confirmationMAC, 32)
	if !ok {
		return fail(CodeBadMAC, "confirmation_mac")
	}
	want, ok := specenc.DecodeB64(mustMAC(q, p), 32)
	if !ok {
		return fail(CodeBadSecret, "pairing_secret")
	}
	if !hmac.Equal(got, want) {
		return fail(CodeMACMismatch, "confirmation MAC does not verify")
	}

	return nil
}

func mustMAC(q PairingQR, p PhonePayload) string {
	m, _ := ConfirmationMAC(q, p)

	return m
}

// CheckOrigin returns pair.origin_mismatch unless the QR's origin equals the phone's pinned one.
func CheckOrigin(q PairingQR, pinned string) error {
	if q.Origin != pinned {
		return fail(CodeOriginMismatch, "QR origin differs from the pinned origin")
	}

	return nil
}

// Equal reports whether two phone payloads hold the same decoded values. The fields are canonical
// text, so text equality is value equality; JSON member order and whitespace never matter.
func (p PhonePayload) Equal(o PhonePayload) bool { return p == o }
