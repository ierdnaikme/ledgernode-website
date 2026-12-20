package mirrorenv

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/subtle"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Pins are what a reader pinned at pairing (the browser) or claim (the server).
type Pins struct {
	InstallationID        string
	PhoneSigningPublicKey []byte // 65 bytes
}

// Self is the browser's identity for opening a key wrap.
type Self struct {
	DeviceID     string
	RecipientKey *ecdh.PrivateKey
}

// State is what the browser remembers between envelopes.
type State struct {
	HighestVersion int64
	Cached         []byte // the cached envelope of the highest version, or nil
}

// Opened is the result of Open. When Open fails after step 5, Header is still set, because the
// browser stores the highest version seen once step 5 has passed.
type Opened struct {
	Header *Header
	// NoOp is true when the envelope is byte-identical to the cached one: nothing was decrypted.
	NoOp bool
	// Content is the inflated mirror JSON, not yet parsed. mirrorschema.OpenEnvelope validates it.
	Content []byte
}

// VerifyForStore runs steps 1 to 5 against the pins and returns the header. The server calls it on
// PUT, and then checks that the version is greater than the stored one.
func VerifyForStore(env []byte, pins Pins) (*Header, error) {
	h, _, err := verify(env, pins)

	return h, err
}

func verify(env []byte, pins Pins) (*Header, parts, error) {
	p, err := split(env) // step 1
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
	pinned := specenc.KeyID(pins.PhoneSigningPublicKey)
	if _, ok := specenc.ParseP256PublicKey(pins.PhoneSigningPublicKey); !ok ||
		subtle.ConstantTimeCompare(h.PhoneSigningKeyID, pinned[:]) != 1 {
		return nil, p, specenc.Errorf(CodeWrongPhoneKey, "phone signing key differs from the pin")
	}
	if !VerifyRaw(pins.PhoneSigningPublicKey, signedBytes(env), p.signature) { // step 5
		return nil, p, specenc.Errorf(CodeSignatureInvalid, "signature does not verify")
	}

	return h, p, nil
}

// Open runs validation steps 1 to 10 and returns the header and the inflated content. Step 11
// (mirror.malformed, mirror.constraint) is mirrorschema.OpenEnvelope, which calls Open.
func Open(env []byte, pins Pins, self Self, state State) (*Opened, error) {
	h, p, err := verify(env, pins)
	if err != nil {
		return nil, err
	}
	out := &Opened{Header: h}
	// Step 6.
	if h.Version < state.HighestVersion {
		return out, specenc.Errorf(CodeVersionRollback, "version %d is below %d", h.Version, state.HighestVersion)
	}
	if h.Version == state.HighestVersion && state.Cached != nil {
		if !bytes.Equal(state.Cached, env) {
			return out, specenc.Errorf(CodeVersionReplay, "same version, different bytes")
		}
		out.NoOp = true

		return out, nil
	}
	contentKey, err := unwrapFor(h, self)
	if err != nil { // steps 7 and 8
		return out, err
	}
	block, err := aes.NewCipher(contentKey)
	if err != nil {
		return out, specenc.Errorf(CodeRecipientOpenFailed, "content key")
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return out, specenc.Errorf(CodeContentOpenFailed, "cipher")
	}
	compressed, err := gcm.Open(nil, h.Nonce, p.ciphertext, contentAAD(p.header)) // step 9
	if err != nil {
		return out, specenc.Errorf(CodeContentOpenFailed, "AES-GCM open failed")
	}
	content, err := Inflate(compressed, h.ContentLength) // step 10
	if err != nil {
		return out, err
	}
	out.Content = content

	return out, nil
}

// unwrapFor finds this browser's entry by key ID and device ID, both, and opens its key wrap.
func unwrapFor(h *Header, self Self) ([]byte, error) {
	id := specenc.KeyID(self.RecipientKey.PublicKey().Bytes())
	var found *Recipient
	for i := range h.Recipients {
		r := &h.Recipients[i]
		if bytes.Equal(r.BrowserRecipientKeyID, id[:]) && r.BrowserDeviceID == self.DeviceID {
			found = r

			break
		}
	}
	if found == nil {
		return nil, specenc.Errorf(CodeRecipientMissing, "no entry for this browser")
	}
	installation, _ := specenc.UUIDBytes(h.InstallationID)
	version := uint64(h.Version) //nolint:gosec // versions are at least 1
	key, err := Unwrap(found.Enc, found.WrappedKey, KeyAAD(installation, version, id[:]), self.RecipientKey)
	if err != nil || len(key) != 32 {
		return nil, specenc.Errorf(CodeRecipientOpenFailed, "HPKE open failed")
	}

	return key, nil
}
