package main

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/hex"
	"fmt"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Fixed identities of the vectors. All of them are public test fixtures.
const (
	installationID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	phoneDeviceID  = "99999999-8888-4777-8666-5555555555ee"
	deviceA        = "11111111-2222-4333-8444-5555555555aa"
	deviceB        = "11111111-2222-4333-8444-5555555555ab"
	deviceC        = "11111111-2222-4333-8444-5555555555ac"
	origin         = "https://ln-web.example.ts.net"
	baseTime       = int64(1_790_000_000_000)
)

// scalar derives a private scalar: SHA-256 of "ln-web vectors|" and the label. The result is
// below the group order for every label used here, which newKeys checks.
func scalar(label string) []byte {
	s := sha256.Sum256([]byte("ln-web vectors|" + label))

	return s[:]
}

type keyPair struct {
	Label string `json:"label"`
	// Scalar is the private scalar, 32 bytes. Test only.
	ScalarHex string `json:"private_scalar_hex"`
	Public    string `json:"public_key"`
	KeyID     string `json:"key_id"`

	scalar []byte
	pub    []byte
}

func (p keyPair) ecdsaKey() *ecdsa.PrivateKey {
	k, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), p.scalar)
	if err != nil {
		panic(err)
	}

	return k
}

func (p keyPair) ecdhKey() *ecdh.PrivateKey {
	k, err := ecdh.P256().NewPrivateKey(p.scalar)
	if err != nil {
		panic(err)
	}

	return k
}

func makeKey(label string) keyPair {
	s := scalar(label)
	priv, err := ecdh.P256().NewPrivateKey(s)
	if err != nil {
		panic(fmt.Sprintf("label %q gives an invalid scalar", label))
	}
	pub := priv.PublicKey().Bytes()
	id := specenc.KeyID(pub)

	return keyPair{
		Label: label, ScalarHex: hex.EncodeToString(s), Public: specenc.EncodeB64(pub),
		KeyID: specenc.EncodeB64(id[:]), scalar: s, pub: pub,
	}
}

type browserKeys struct {
	DeviceID  string  `json:"device_id"`
	Recipient keyPair `json:"recipient"`
	Signing   keyPair `json:"signing"`
}

type keys struct {
	phoneSigning, phoneInbox, otherPhoneSigning keyPair
	browsers                                    map[string]browserKeys
}

func newKeys() *keys {
	k := &keys{
		phoneSigning: makeKey("phone signing"), phoneInbox: makeKey("phone inbox"),
		otherPhoneSigning: makeKey("other phone signing"),
		browsers:          map[string]browserKeys{},
	}
	for name, id := range map[string]string{"A": deviceA, "B": deviceB, "C": deviceC} {
		k.browsers[name] = browserKeys{
			DeviceID: id, Recipient: makeKey("browser " + name + " recipient"), Signing: makeKey("browser " + name + " signing"),
		}
	}

	return k
}

// file is the shape of keys.json.
func (k *keys) file() any {
	return map[string]any{
		"description":     "Test-only keys for every vector. The private scalars are public fixtures and must never be used outside tests.",
		"derivation":      "private scalar = SHA-256(\"ln-web vectors|\" + label); public_key and key_id are canonical base64url (65 and 32 bytes); key_id = SHA-256(public key); scalars are hex",
		"installation_id": installationID,
		"origin":          origin,
		"phone": map[string]any{
			"device_id": phoneDeviceID, "signing": k.phoneSigning, "inbox": k.phoneInbox,
		},
		"other_phone": map[string]any{"signing": k.otherPhoneSigning},
		"browsers":    k.browsers,
		"pairing": map[string]any{
			"setup_token":    specenc.EncodeB64(scalar("setup token")),
			"pairing_id":     specenc.EncodeB64(scalar("pairing id")),
			"pairing_secret": specenc.EncodeB64(scalar("pairing secret")),
		},
	}
}
