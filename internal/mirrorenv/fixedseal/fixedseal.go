// Package fixedseal makes reproducible envelopes, for the vector generator and tests only.
//
// Go 1.26 and later ignore custom random readers, so crypto/hpke cannot be given a fixed
// ephemeral key. This package therefore implements RFC 9180's Encap and key schedule itself
// (base mode, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM) with crypto/ecdh, crypto/hkdf
// and crypto/hmac, so that vectors can pin the ephemeral key, the shared secret, the key and the
// base nonce. Tests open its output with crypto/hpke, which cross-checks the two.
//
// It lives in its own package so that mirrorenv, which the server links in, carries no code that
// takes a fixed key. Nothing in production imports this package.
package fixedseal

import (
	"crypto"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"errors"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
)

// HPKE ciphersuite identifiers: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM.
const (
	kemID  = 0x0010
	kdfID  = 0x0001
	aeadID = 0x0002
)

// Result holds a wrap and every intermediate value the HPKE known-answer vectors publish.
type Result struct {
	SkE          []byte // the ephemeral private scalar, as given
	PkE          []byte // enc
	PkR          []byte
	DH           []byte
	SharedSecret []byte
	Key          []byte
	BaseNonce    []byte
	Ciphertext   []byte
}

func i2osp2(v int) []byte {
	var b [2]byte
	binary.BigEndian.PutUint16(b[:], uint16(v)) //nolint:gosec // small constants

	return b[:]
}

func concat(parts ...[]byte) []byte {
	var out []byte
	for _, p := range parts {
		out = append(out, p...)
	}

	return out
}

func labeledExtract(suiteID, salt []byte, label string, ikm []byte) ([]byte, error) {
	return hkdf.Extract(sha256.New, concat([]byte("HPKE-v1"), suiteID, []byte(label), ikm), salt)
}

func labeledExpand(suiteID, prk []byte, label string, info []byte, length int) ([]byte, error) {
	labeled := concat(i2osp2(length), []byte("HPKE-v1"), suiteID, []byte(label), info)

	return hkdf.Expand(sha256.New, prk, string(labeled), length)
}

// Wrap runs HPKE base mode Encap, KeySchedule and the first Seal with a fixed ephemeral private
// scalar (32 bytes), as RFC 9180 section 4 and 5 define them.
func Wrap(skE, pkR, info, aad, plaintext []byte) (*Result, error) {
	curve := ecdh.P256()
	priv, err := curve.NewPrivateKey(skE)
	if err != nil {
		return nil, err
	}
	pub, err := curve.NewPublicKey(pkR)
	if err != nil {
		return nil, err
	}
	dh, err := priv.ECDH(pub)
	if err != nil {
		return nil, err
	}
	enc := priv.PublicKey().Bytes()
	kemSuite := concat([]byte("KEM"), i2osp2(kemID))
	eaePRK, err := labeledExtract(kemSuite, nil, "eae_prk", dh)
	if err != nil {
		return nil, err
	}
	shared, err := labeledExpand(kemSuite, eaePRK, "shared_secret", concat(enc, pkR), 32)
	if err != nil {
		return nil, err
	}

	suite := concat([]byte("HPKE"), i2osp2(kemID), i2osp2(kdfID), i2osp2(aeadID))
	pskIDHash, err := labeledExtract(suite, nil, "psk_id_hash", nil)
	if err != nil {
		return nil, err
	}
	infoHash, err := labeledExtract(suite, nil, "info_hash", info)
	if err != nil {
		return nil, err
	}
	context := concat([]byte{0x00}, pskIDHash, infoHash) // mode_base
	secret, err := labeledExtract(suite, shared, "secret", nil)
	if err != nil {
		return nil, err
	}
	key, err := labeledExpand(suite, secret, "key", context, 32)
	if err != nil {
		return nil, err
	}
	baseNonce, err := labeledExpand(suite, secret, "base_nonce", context, 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// The first message uses sequence number 0, so the nonce is the base nonce.
	ct := gcm.Seal(nil, baseNonce, plaintext, aad)

	return &Result{
		SkE: skE, PkE: enc, PkR: pkR, DH: dh, SharedSecret: shared, Key: key, BaseNonce: baseNonce, Ciphertext: ct,
	}, nil
}

// Fixed holds the values that Seal would draw at random.
type Fixed struct {
	ContentKey [32]byte
	Nonce      [12]byte
	// Ephemeral maps a recipient's device ID to the ephemeral private scalar of its key wrap.
	Ephemeral map[string][]byte
}

// Seal builds an envelope like mirrorenv.Seal with every random value fixed. With an
// *ecdsa.PrivateKey signer the signature is deterministic, so the bytes are reproducible.
func Seal(in mirrorenv.SealInput, f Fixed, signer crypto.Signer) ([]byte, error) {
	wrap := func(contentKey, aad []byte, r mirrorenv.BrowserKey) ([]byte, []byte, error) {
		skE, ok := f.Ephemeral[r.DeviceID]
		if !ok {
			return nil, nil, errors.New("fixedseal: no ephemeral key for " + r.DeviceID)
		}
		res, err := Wrap(skE, r.PublicKey, mirrorenv.KeyInfo(), aad, contentKey)
		if err != nil {
			return nil, nil, err
		}

		return res.PkE, res.Ciphertext, nil
	}

	return mirrorenv.SealWith(in, f.ContentKey, f.Nonce, wrap, signer)
}
