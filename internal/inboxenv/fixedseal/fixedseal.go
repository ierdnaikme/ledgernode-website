// Package fixedseal makes reproducible inbox items, for the vector generator and tests only.
//
// Go 1.26 and later ignore custom random readers, so crypto/hpke cannot be given a fixed
// ephemeral key. This package uses mirrorenv/fixedseal's implementation of RFC 9180's Encap and
// key schedule, and tests open its output with crypto/hpke, which cross-checks the two.
//
// It lives in its own package so that inboxenv, which the server links in, carries no code that
// takes a fixed key. Nothing in production imports this package.
package fixedseal

import (
	"crypto"
	"crypto/ecdh"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	mirrorfixed "github.com/ierdnaikme/ledgernode-website/internal/mirrorenv/fixedseal"
)

// Seal builds an item like inboxenv.Seal with the ephemeral private scalar (32 bytes) fixed. With
// an *ecdsa.PrivateKey signer the signature is deterministic, so the bytes are reproducible.
func Seal(in inboxenv.SealInput, ephemeral []byte, signer crypto.Signer) ([]byte, error) {
	encap := func(recipient, info []byte) ([]byte, func(aad, plaintext []byte) ([]byte, error), error) {
		priv, err := ecdh.P256().NewPrivateKey(ephemeral)
		if err != nil {
			return nil, nil, err
		}
		seal := func(aad, plaintext []byte) ([]byte, error) {
			res, err := mirrorfixed.Wrap(ephemeral, recipient, info, aad, plaintext)
			if err != nil {
				return nil, err
			}

			return res.Ciphertext, nil
		}

		return priv.PublicKey().Bytes(), seal, nil
	}

	return inboxenv.SealWith(in, encap, signer)
}
