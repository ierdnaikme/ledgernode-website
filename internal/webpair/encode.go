package webpair

import (
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// The Encode functions write the compact JSON text of a payload, with members in ASCII byte order
// of their names. They do not validate; the Parse functions do.

// Encode writes the claim QR text.
func (q ClaimQR) Encode() []byte {
	return new(specenc.ObjectBuilder).Str("origin", q.Origin).Str("protocol", ProtocolClaim).
		Str("setup_token", q.SetupToken).Int("v", Version).Bytes()
}

// Encode writes the body of POST /v1/claim.
func (r ClaimRequest) Encode() []byte {
	return new(specenc.ObjectBuilder).Str("phone_inbox_public_key", r.PhoneInboxPublicKey).
		Str("phone_signing_public_key", r.PhoneSigningPublicKey).Str("protocol", ProtocolClaim).
		Str("setup_token", r.SetupToken).Int("v", Version).Bytes()
}

// Encode writes the body of POST /v1/pair/start.
func (r PairStartRequest) Encode() []byte {
	return new(specenc.ObjectBuilder).Str("browser_label", r.BrowserLabel).
		Str("browser_recipient_public_key", r.BrowserRecipientPublicKey).
		Str("browser_signing_public_key", r.BrowserSigningPublicKey).Str("protocol", ProtocolPair).
		Int("v", Version).Bytes()
}

// Encode writes the pairing QR text.
func (q PairingQR) Encode() []byte {
	return new(specenc.ObjectBuilder).Str("browser_device_id", q.BrowserDeviceID).
		Str("browser_label", q.BrowserLabel).Str("browser_recipient_public_key", q.BrowserRecipientPublicKey).
		Str("browser_signing_public_key", q.BrowserSigningPublicKey).Str("origin", q.Origin).
		Str("pairing_id", q.PairingID).Str("pairing_secret", q.PairingSecret).
		Str("protocol", ProtocolPair).Int("v", Version).Bytes()
}

// Encode writes the phone payload.
func (p PhonePayload) Encode() []byte {
	return new(specenc.ObjectBuilder).Str("installation_id", p.InstallationID).
		Str("phone_device_id", p.PhoneDeviceID).Str("phone_inbox_public_key", p.PhoneInboxPublicKey).
		Str("phone_signing_public_key", p.PhoneSigningPublicKey).Str("protocol", ProtocolPair).
		Int("v", Version).Bytes()
}

// Encode writes the body of POST /v1/pair/{id}/complete.
func (r CompleteRequest) Encode() []byte {
	return new(specenc.ObjectBuilder).Str("confirmation_mac", r.ConfirmationMAC).
		Raw("phone", r.Phone.Encode()).Bytes()
}

// Encode writes the status answer.
func (a StatusAnswer) Encode() []byte {
	b := new(specenc.ObjectBuilder)
	if a.State == StateCompleted {
		b.Str("confirmation_mac", a.ConfirmationMAC).Raw("phone", a.Phone.Encode())
	}

	return b.Str("state", a.State).Bytes()
}
