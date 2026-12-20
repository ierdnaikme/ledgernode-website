package inboxenv

import (
	"crypto"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/hpke"
	"errors"
	"fmt"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// SealInput is what a browser sends.
type SealInput struct {
	InstallationID      string
	ItemID              string
	BrowserDeviceID     string
	CreatedAtMs         int64
	PhoneInboxPublicKey []byte // 65 bytes
	Proposal            []byte // the proposal JSON
}

// Encapsulator starts an HPKE context for a recipient key and returns the encapsulated key. The
// seal function it returns encrypts the one message under the given AAD. The header carries the
// encapsulated key and is the AAD, so the sender needs the key before it can seal.
type Encapsulator func(recipient, info []byte) (enc []byte, seal func(aad, plaintext []byte) ([]byte, error), err error)

// HPKEEncap is the production Encapsulator: RFC 9180 base mode, DHKEM(P-256, HKDF-SHA256),
// HKDF-SHA256 and AES-256-GCM, through crypto/hpke, with a random ephemeral key.
func HPKEEncap(recipient, info []byte) ([]byte, func(aad, plaintext []byte) ([]byte, error), error) {
	pk, err := hpke.DHKEM(ecdh.P256()).NewPublicKey(recipient)
	if err != nil {
		return nil, nil, err
	}
	enc, sender, err := hpke.NewSender(pk, hpke.HKDFSHA256(), hpke.AES256GCM(), info)
	if err != nil {
		return nil, nil, err
	}

	return enc, sender.Seal, nil
}

// Seal builds an item with a random ephemeral key. The signer must hold an ECDSA P-256 key, and
// signs deterministically (RFC 6979) when it is an *ecdsa.PrivateKey.
func Seal(in SealInput, signer crypto.Signer) ([]byte, error) {
	return SealWith(in, HPKEEncap, signer)
}

// SealWith is Seal with the encapsulation supplied by the caller. The vector generator uses it
// (through internal/inboxenv/fixedseal) to get reproducible bytes.
func SealWith(in SealInput, encap Encapsulator, signer crypto.Signer) ([]byte, error) {
	if !specenc.ValidUUID(in.InstallationID) || !specenc.ValidUUID(in.ItemID) ||
		!specenc.ValidUUID(in.BrowserDeviceID) || in.CreatedAtMs < 0 || in.CreatedAtMs > specenc.MaxIntegerMagnitude {
		return nil, errors.New("inboxenv: bad ID or time")
	}
	if _, ok := specenc.ParseP256PublicKey(in.PhoneInboxPublicKey); !ok {
		return nil, errors.New("inboxenv: bad phone inbox key")
	}
	if n := len(in.Proposal); n < MinProposal || n > MaxProposal {
		return nil, fmt.Errorf("inboxenv: proposal is %d bytes, want %d to %d", n, MinProposal, MaxProposal)
	}
	pub, ok := signer.Public().(*ecdsa.PublicKey)
	if !ok {
		return nil, errors.New("inboxenv: signer is not an ECDSA key")
	}
	browserKey, err := pub.Bytes()
	if err != nil {
		return nil, err
	}

	enc, seal, err := encap(in.PhoneInboxPublicKey, []byte(DomainInfo))
	if err != nil {
		return nil, err
	}
	phoneID, browserID := specenc.KeyID(in.PhoneInboxPublicKey), specenc.KeyID(browserKey)
	header := EncodeHeader(Header{
		BrowserDeviceID: in.BrowserDeviceID, BrowserSigningKeyID: browserID[:], CreatedAtMs: in.CreatedAtMs,
		Enc: enc, InstallationID: in.InstallationID, ItemID: in.ItemID, PhoneInboxKeyID: phoneID[:],
		Protocol: Protocol, V: 1,
	})
	ciphertext, err := seal(ItemAAD(header), in.Proposal)
	if err != nil {
		return nil, err
	}
	unsigned := Assemble(header, ciphertext, make([]byte, signatureLength))
	sig, err := mirrorenv.SignRaw(signer, SignedBytes(unsigned))
	if err != nil {
		return nil, err
	}

	return Assemble(header, ciphertext, sig), nil
}
