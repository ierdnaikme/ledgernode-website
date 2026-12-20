package main

import (
	"encoding/hex"
	"fmt"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv/fixedseal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

type hpkeCase struct {
	Name         string `json:"name"`
	Description  string `json:"description"`
	SkRHex       string `json:"skR_hex"`
	PkRHex       string `json:"pkR_hex"`
	SkEHex       string `json:"skE_hex"`
	EncHex       string `json:"enc_hex"`
	DHHex        string `json:"dh_hex"`
	InfoHex      string `json:"info_hex"`
	AADHex       string `json:"aad_hex"`
	SharedHex    string `json:"shared_secret_hex"`
	KeyHex       string `json:"key_hex"`
	BaseNonceHex string `json:"base_nonce_hex"`
	PlaintextHex string `json:"plaintext_hex"`
	CipherHex    string `json:"ciphertext_hex"`
}

type hpkeFailure struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Case        string `json:"case"`
	// Mutation names what is changed in the named case before opening: aad_hex, info_hex,
	// enc_hex or ciphertext_hex is replaced by Value (hex).
	Mutation string `json:"mutation"`
	Value    string `json:"value_hex"`
}

func buildHPKE(k *keys) (any, error) {
	inst, _ := specenc.UUIDBytes(installationID)
	var cases []hpkeCase
	add := func(name, desc string, recipient keyPair, skE []byte, info, aad, pt []byte) error {
		res, err := fixedseal.Wrap(skE, recipient.pub, info, aad, pt)
		if err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		cases = append(cases, hpkeCase{
			Name: name, Description: desc, SkRHex: recipient.ScalarHex, PkRHex: hex.EncodeToString(recipient.pub),
			SkEHex: hex.EncodeToString(skE), EncHex: hex.EncodeToString(res.PkE), DHHex: hex.EncodeToString(res.DH),
			InfoHex: hex.EncodeToString(info), AADHex: hex.EncodeToString(aad), SharedHex: hex.EncodeToString(res.SharedSecret),
			KeyHex: hex.EncodeToString(res.Key), BaseNonceHex: hex.EncodeToString(res.BaseNonce),
			PlaintextHex: hex.EncodeToString(pt), CipherHex: hex.EncodeToString(res.Ciphertext),
		})

		return nil
	}
	contentKey := scalar("content key")
	a, b := k.browsers["A"].Recipient, k.browsers["B"].Recipient
	idA, idB := specenc.KeyID(a.pub), specenc.KeyID(b.pub)
	if err := add("key-wrap-browser-a", "The key wrap of the spec for browser A: info LNWEB-MIRROR-KEY-v1, AAD with the installation ID, version 5 and A's key ID, a 32-byte content key.",
		a, scalar("hpke ephemeral a"), mirrorenv.KeyInfo(), mirrorenv.KeyAAD(inst, 5, idA[:]), contentKey); err != nil {
		return nil, err
	}
	if err := add("key-wrap-browser-b", "The same for browser B and version 6.",
		b, scalar("hpke ephemeral b"), mirrorenv.KeyInfo(), mirrorenv.KeyAAD(inst, 6, idB[:]), contentKey); err != nil {
		return nil, err
	}
	if err := add("empty-info-and-aad", "Empty info and AAD, to exercise the labeled extract and expand with empty inputs.",
		a, scalar("hpke ephemeral c"), nil, nil, contentKey); err != nil {
		return nil, err
	}
	if err := add("long-plaintext", "A 100-byte plaintext, which spans more than one AES block.",
		b, scalar("hpke ephemeral d"), []byte("another info"), []byte("another aad"), append(contentKey, make([]byte, 68)...)); err != nil {
		return nil, err
	}
	wrongAAD := mirrorenv.KeyAAD(inst, 99, idA[:])
	other := specenc.KeyID(b.pub)
	failures := []hpkeFailure{
		{"aad-with-another-version", "Opening key-wrap-browser-a with the AAD of version 99 must fail.", "key-wrap-browser-a", "aad_hex", hex.EncodeToString(wrongAAD)},
		{"aad-with-another-key-id", "Opening key-wrap-browser-a with B's key ID in the AAD must fail.", "key-wrap-browser-a", "aad_hex", hex.EncodeToString(mirrorenv.KeyAAD(inst, 5, other[:]))},
		{"empty-aad", "Opening key-wrap-browser-a with an empty AAD must fail.", "key-wrap-browser-a", "aad_hex", ""},
		{"another-info", "Opening key-wrap-browser-a with another info must fail.", "key-wrap-browser-a", "info_hex", hex.EncodeToString([]byte("LNWEB-MIRROR-KEY-v2"))},
		{"flipped-ciphertext", "A changed ciphertext must fail.", "key-wrap-browser-a", "ciphertext_hex", flipHex(cases[0].CipherHex)},
		{"another-enc", "The encapsulated key of the other case must fail.", "key-wrap-browser-a", "enc_hex", cases[1].EncHex},
	}

	return map[string]any{
		"description":   "HPKE known answers (RFC 9180 base mode) for the key wrap: DHKEM(P-256, HKDF-SHA256) 0x0010, HKDF-SHA256 0x0001, AES-256-GCM 0x0002. Every value is hex. The ephemeral key skE is fixed, so every number is reproducible. A reader opens ciphertext_hex with skR, enc, info and aad and must get plaintext_hex. The first message uses sequence number 0, so the nonce is base_nonce.",
		"suite":         map[string]any{"mode": 0, "kem_id": 16, "kdf_id": 1, "aead_id": 2},
		"cases":         cases,
		"open_failures": failures,
	}, nil
}

func flipHex(h string) string {
	b, _ := hex.DecodeString(h)
	b[len(b)-1] ^= 1

	return hex.EncodeToString(b)
}
