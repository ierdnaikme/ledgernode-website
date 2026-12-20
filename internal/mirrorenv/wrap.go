package mirrorenv

import (
	"crypto/ecdh"
	"crypto/hpke"
	"encoding/binary"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// BrowserKey is a recipient the phone wraps the content key for.
type BrowserKey struct {
	DeviceID  string
	PublicKey []byte // 65 bytes
}

// Wrapper wraps a content key for one recipient under the given AAD. HPKEWrap is the production
// wrapper. SealWith takes any, so that vectors can fix the ephemeral key.
type Wrapper func(contentKey, aad []byte, r BrowserKey) (enc, wrapped []byte, err error)

// KeyInfo is the HPKE info of the key wrap.
func KeyInfo() []byte { return []byte(DomainKey) }

// KeyAAD is ASCII(DomainKeyAAD) || installation_id (16 raw bytes) || uint64_be(version) ||
// browser_recipient_key_id (32 raw bytes).
func KeyAAD(installationID [16]byte, version uint64, keyID []byte) []byte {
	var v [8]byte
	binary.BigEndian.PutUint64(v[:], version)

	return specenc.Concat([]byte(DomainKeyAAD), installationID[:], v[:], keyID)
}

// HPKEWrap seals the content key with RFC 9180 base mode, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and
// AES-256-GCM, through crypto/hpke. The ephemeral key is random.
func HPKEWrap(contentKey, aad []byte, r BrowserKey) ([]byte, []byte, error) {
	pk, err := hpke.DHKEM(ecdh.P256()).NewPublicKey(r.PublicKey)
	if err != nil {
		return nil, nil, err
	}
	enc, sender, err := hpke.NewSender(pk, hpke.HKDFSHA256(), hpke.AES256GCM(), KeyInfo())
	if err != nil {
		return nil, nil, err
	}
	wrapped, err := sender.Seal(aad, contentKey)
	if err != nil {
		return nil, nil, err
	}

	return enc, wrapped, nil
}

// Unwrap opens a key wrap with the browser's recipient private key.
func Unwrap(enc, wrapped, aad []byte, key *ecdh.PrivateKey) ([]byte, error) {
	priv, err := hpke.NewDHKEMPrivateKey(key)
	if err != nil {
		return nil, err
	}
	recipient, err := hpke.NewRecipient(enc, priv, hpke.HKDFSHA256(), hpke.AES256GCM(), KeyInfo())
	if err != nil {
		return nil, err
	}

	return recipient.Open(aad, wrapped)
}
