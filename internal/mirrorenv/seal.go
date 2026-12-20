package mirrorenv

import (
	"crypto"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/rand"
	"errors"
	"fmt"
	"sort"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// SealInput is what the phone publishes.
type SealInput struct {
	InstallationID string
	Version        int64
	CreatedAtMs    int64
	Minor          int
	Recipients     []BrowserKey
	Content        []byte // the mirror JSON
}

// Seal builds an envelope with a random content key and nonce and the crypto/hpke key wrap. The
// signer must hold an ECDSA P-256 key, and signs deterministically (RFC 6979) when it is an
// *ecdsa.PrivateKey.
func Seal(in SealInput, signer crypto.Signer) ([]byte, error) {
	var key [32]byte
	var nonce [12]byte
	if _, err := rand.Read(key[:]); err != nil {
		return nil, err
	}
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}

	return SealWith(in, key, nonce, HPKEWrap, signer)
}

// SealWith is Seal with the random inputs supplied by the caller. Production code uses Seal. The
// vector generator uses SealWith (through internal/mirrorenv/fixedseal) to get reproducible bytes.
func SealWith(in SealInput, contentKey [32]byte, nonce [12]byte, wrap Wrapper, signer crypto.Signer) ([]byte, error) {
	installation, ok := specenc.UUIDBytes(in.InstallationID)
	if !ok || in.Version < 1 || in.CreatedAtMs < 0 || in.Minor < 0 || in.Minor > MaxMinor {
		return nil, errors.New("mirrorenv: bad installation ID, version, time or minor")
	}
	if n := len(in.Recipients); n < 1 || n > MaxRecipients {
		return nil, fmt.Errorf("mirrorenv: %d recipients, want 1 to %d", n, MaxRecipients)
	}
	if n := len(in.Content); n < 2 || n > MaxContent {
		return nil, fmt.Errorf("mirrorenv: content is %d bytes", n)
	}
	pub, ok := signer.Public().(*ecdsa.PublicKey)
	if !ok {
		return nil, errors.New("mirrorenv: signer is not an ECDSA key")
	}
	phoneKey, err := pub.Bytes()
	if err != nil {
		return nil, err
	}

	recipients := make([]Recipient, 0, len(in.Recipients))
	seenDevice := map[string]bool{}
	for _, r := range in.Recipients {
		if _, ok := specenc.ParseP256PublicKey(r.PublicKey); !ok || !specenc.ValidUUID(r.DeviceID) || seenDevice[r.DeviceID] {
			return nil, errors.New("mirrorenv: bad or duplicate recipient")
		}
		seenDevice[r.DeviceID] = true
		id := specenc.KeyID(r.PublicKey)
		enc, wrapped, err := wrap(contentKey[:], KeyAAD(installation, uint64(in.Version), id[:]), r)
		if err != nil {
			return nil, err
		}
		recipients = append(recipients, Recipient{
			BrowserDeviceID: r.DeviceID, BrowserRecipientKeyID: id[:], Enc: enc, WrappedKey: wrapped,
		})
	}
	sort.Slice(recipients, func(i, j int) bool {
		return specenc.EncodeB64(recipients[i].BrowserRecipientKeyID) < specenc.EncodeB64(recipients[j].BrowserRecipientKeyID)
	})
	for i := 1; i < len(recipients); i++ {
		if string(recipients[i].BrowserRecipientKeyID) == string(recipients[i-1].BrowserRecipientKeyID) {
			return nil, errors.New("mirrorenv: duplicate recipient key")
		}
	}

	keyID := specenc.KeyID(phoneKey)
	header := EncodeHeader(Header{
		ContentLength: int64(len(in.Content)), CreatedAtMs: in.CreatedAtMs, InstallationID: in.InstallationID,
		SchemaMajor: 1, SchemaMinor: int64(in.Minor), Nonce: nonce[:], PhoneSigningKeyID: keyID[:],
		Protocol: Protocol, Recipients: recipients, V: 1, Version: in.Version,
	})
	compressed, err := Deflate(in.Content)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(contentKey[:])
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	ciphertext := gcm.Seal(nil, nonce[:], compressed, contentAAD(header))
	if len(ciphertext) > MaxCiphertext {
		return nil, errors.New("mirrorenv: ciphertext exceeds 16 MiB")
	}
	unsigned := assemble(header, ciphertext, make([]byte, signatureLength))
	sig, err := SignRaw(signer, signedBytes(unsigned))
	if err != nil {
		return nil, err
	}

	return assemble(header, ciphertext, sig), nil
}
