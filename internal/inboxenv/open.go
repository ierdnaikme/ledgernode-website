package inboxenv

import (
	"crypto/ecdh"
	"crypto/hpke"
	"crypto/subtle"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Pins are what a reader pinned at claim or pairing.
type Pins struct {
	InstallationID      string
	PhoneInboxPublicKey []byte // 65 bytes
}

// Browser is a browser the reader accepts items from.
type Browser struct {
	DeviceID         string
	SigningPublicKey []byte // 65 bytes
}

// BrowserLookup finds a browser by device ID. The phone passes the browsers it paired. The server
// passes only the authenticated device (SingleBrowser).
type BrowserLookup func(deviceID string) (Browser, bool)

// SingleBrowser accepts exactly one browser: the server's authenticated device with the signing key
// it registered.
func SingleBrowser(b Browser) BrowserLookup {
	return func(deviceID string) (Browser, bool) { return b, deviceID == b.DeviceID }
}

// Opened is the result of Open. When Open fails at step 6, Header is still set: the item is
// authentic, and the phone records a result for it.
type Opened struct {
	Header *Header
	// Proposal is the decrypted proposal JSON, not yet parsed. internal/proposal validates it.
	Proposal []byte
}

// VerifyForStore runs steps 1 to 5 and returns the header. The server calls it on POST with the
// authenticated browser (SingleBrowser), and reads nothing inside the ciphertext.
func VerifyForStore(item []byte, pins Pins, browsers BrowserLookup) (*Header, error) {
	h, _, err := verify(item, pins, browsers)

	return h, err
}

func verify(item []byte, pins Pins, browsers BrowserLookup) (*Header, parts, error) {
	p, err := split(item) // step 1
	if err != nil {
		return nil, p, err
	}
	h, err := ParseHeader(p.header) // step 2
	if err != nil {
		return nil, p, err
	}
	if err := CheckSupported(h); err != nil { // step 3
		return nil, p, err
	}
	if h.InstallationID != pins.InstallationID { // step 4
		return nil, p, specenc.Errorf(CodeWrongInstallation, "installation differs from the pin")
	}
	pinned := specenc.KeyID(pins.PhoneInboxPublicKey)
	if _, ok := specenc.ParseP256PublicKey(pins.PhoneInboxPublicKey); !ok ||
		subtle.ConstantTimeCompare(h.PhoneInboxKeyID, pinned[:]) != 1 {
		return nil, p, specenc.Errorf(CodeWrongPhoneKey, "phone inbox key differs from the pin")
	}
	browser, ok := browsers(h.BrowserDeviceID)
	if !ok {
		return nil, p, specenc.Errorf(CodeUnknownBrowser, "browser is not paired")
	}
	keyID := specenc.KeyID(browser.SigningPublicKey)
	if _, ok := specenc.ParseP256PublicKey(browser.SigningPublicKey); !ok ||
		subtle.ConstantTimeCompare(h.BrowserSigningKeyID, keyID[:]) != 1 {
		return nil, p, specenc.Errorf(CodeUnknownBrowser, "signing key differs from the browser's")
	}
	if !mirrorenv.VerifyRaw(browser.SigningPublicKey, SignedBytes(item), p.signature) { // step 5
		return nil, p, specenc.Errorf(CodeSignatureInvalid, "signature does not verify")
	}

	return h, p, nil
}

// Open runs validation steps 1 to 6 with the phone's pins and inbox private key, and returns the
// header and the decrypted proposal. Step 7 (the proposal) is internal/proposal.
func Open(item []byte, pins Pins, browsers BrowserLookup, inboxKey *ecdh.PrivateKey) (*Opened, error) {
	h, p, err := verify(item, pins, browsers)
	if err != nil {
		return nil, err
	}
	out := &Opened{Header: h}
	priv, err := hpke.NewDHKEMPrivateKey(inboxKey)
	if err != nil {
		return out, specenc.Errorf(CodeContentOpenFailed, "inbox key")
	}
	recipient, err := hpke.NewRecipient(h.Enc, priv, hpke.HKDFSHA256(), hpke.AES256GCM(), []byte(DomainInfo))
	if err != nil {
		return out, specenc.Errorf(CodeContentOpenFailed, "HPKE setup failed")
	}
	proposal, err := recipient.Open(ItemAAD(p.header), p.ciphertext) // step 6
	if err != nil {
		return out, specenc.Errorf(CodeContentOpenFailed, "HPKE open failed")
	}
	out.Proposal = proposal

	return out, nil
}
