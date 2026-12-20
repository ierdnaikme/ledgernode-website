package mirrorenv

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/asn1"
	"errors"
	"math/big"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// signedBytes is ASCII(DomainSig) || envelope[8 : len-64], which covers both length prefixes, the
// header and the ciphertext exactly as they appear.
func signedBytes(env []byte) []byte {
	return specenc.Concat([]byte(DomainSig), env[len(Magic):len(env)-signatureLength])
}

type asn1Signature struct{ R, S *big.Int }

// ASN1ToRaw converts a DER ECDSA signature to 64 bytes of r || s, each left-padded to 32 bytes.
func ASN1ToRaw(der []byte) ([]byte, error) {
	var sig asn1Signature
	rest, err := asn1.Unmarshal(der, &sig)
	if err != nil || len(rest) != 0 || sig.R == nil || sig.S == nil || sig.R.Sign() <= 0 || sig.S.Sign() <= 0 {
		return nil, errors.New("mirrorenv: bad DER signature")
	}
	if sig.R.BitLen() > 256 || sig.S.BitLen() > 256 {
		return nil, errors.New("mirrorenv: signature value too large")
	}
	out := make([]byte, signatureLength)
	sig.R.FillBytes(out[:32])
	sig.S.FillBytes(out[32:])

	return out, nil
}

// RawToASN1 converts r || s to DER. It rejects a zero value and a value that is not below the group
// order. Short values encode in their minimal DER form.
func RawToASN1(raw []byte) ([]byte, error) {
	if len(raw) != signatureLength {
		return nil, errors.New("mirrorenv: signature is not 64 bytes")
	}
	r := new(big.Int).SetBytes(raw[:32])
	s := new(big.Int).SetBytes(raw[32:])
	n := elliptic.P256().Params().N
	if r.Sign() == 0 || s.Sign() == 0 || r.Cmp(n) >= 0 || s.Cmp(n) >= 0 {
		return nil, errors.New("mirrorenv: signature value out of range")
	}

	return asn1.Marshal(asn1Signature{r, s})
}

// SignRaw signs message (without the domain, which it adds) and returns r || s. The signature is
// deterministic when the signer is an *ecdsa.PrivateKey, because it passes no random source (RFC
// 6979).
func SignRaw(signer crypto.Signer, signedInput []byte) ([]byte, error) {
	digest := sha256.Sum256(signedInput)
	der, err := signer.Sign(nil, digest[:], crypto.SHA256)
	if err != nil {
		return nil, err
	}

	return ASN1ToRaw(der)
}

// VerifyRaw checks r || s over input with a 65-byte public key. It accepts high-S and low-S.
func VerifyRaw(public, input, raw []byte) bool {
	key, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), public)
	if err != nil {
		return false
	}
	der, err := RawToASN1(raw)
	if err != nil {
		return false
	}
	digest := sha256.Sum256(input)

	return ecdsa.VerifyASN1(key, digest[:], der)
}
