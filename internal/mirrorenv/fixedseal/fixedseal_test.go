package fixedseal

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hpke"
	"crypto/rand"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

func scalar(seed byte) []byte {
	b := make([]byte, 32)
	for i := range b {
		b[i] = seed ^ byte(i*7+1)
	}

	return b
}

// The output of this package's own RFC 9180 code must open with crypto/hpke, for random keys and
// for several infos, AADs and plaintexts.
func TestWrapOpensWithCryptoHPKE(t *testing.T) {
	for i := 0; i < 8; i++ {
		recipient, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		info, aad, pt := bytes.Repeat([]byte{byte(i)}, i*5), bytes.Repeat([]byte{0xaa}, i*3), bytes.Repeat([]byte{byte(i)}, 32+i)
		res, err := Wrap(scalar(byte(10+i)), recipient.PublicKey().Bytes(), info, aad, pt)
		if err != nil {
			t.Fatal(err)
		}
		priv, err := hpke.NewDHKEMPrivateKey(recipient)
		if err != nil {
			t.Fatal(err)
		}
		ctx, err := hpke.NewRecipient(res.PkE, priv, hpke.HKDFSHA256(), hpke.AES256GCM(), info)
		if err != nil {
			t.Fatal(err)
		}
		got, err := ctx.Open(aad, res.Ciphertext)
		if err != nil || !bytes.Equal(got, pt) {
			t.Fatalf("case %d: crypto/hpke could not open the wrap: %v", i, err)
		}
		if len(res.SharedSecret) != 32 || len(res.Key) != 32 || len(res.BaseNonce) != 12 || len(res.PkE) != 65 {
			t.Errorf("intermediate sizes: %d %d %d %d", len(res.SharedSecret), len(res.Key), len(res.BaseNonce), len(res.PkE))
		}
		// The wrong AAD or info must fail, so the test is not vacuous.
		if _, err := ctx.Open([]byte("other"), res.Ciphertext); err == nil {
			t.Error("wrong AAD opened")
		}
	}
}

// A second run with the same inputs gives the same bytes, and a different ephemeral key changes them.
func TestWrapIsDeterministic(t *testing.T) {
	r, _ := ecdh.P256().NewPrivateKey(scalar(3))
	a, _ := Wrap(scalar(4), r.PublicKey().Bytes(), []byte("info"), []byte("aad"), []byte("secret"))
	b, _ := Wrap(scalar(4), r.PublicKey().Bytes(), []byte("info"), []byte("aad"), []byte("secret"))
	if !bytes.Equal(a.Ciphertext, b.Ciphertext) || !bytes.Equal(a.SharedSecret, b.SharedSecret) {
		t.Error("not deterministic")
	}
	c, _ := Wrap(scalar(5), r.PublicKey().Bytes(), []byte("info"), []byte("aad"), []byte("secret"))
	if bytes.Equal(a.Ciphertext, c.Ciphertext) || bytes.Equal(a.PkE, c.PkE) {
		t.Error("a different ephemeral key must change the output")
	}
}

func TestSealIsReproducibleAndOpens(t *testing.T) {
	phone, _ := ecdsa.ParseRawPrivateKey(elliptic.P256(), scalar(40))
	phonePub, _ := phone.PublicKey.Bytes()
	a, _ := ecdh.P256().NewPrivateKey(scalar(41))
	b, _ := ecdh.P256().NewPrivateKey(scalar(42))
	const (
		inst = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
		devA = "11111111-2222-4333-8444-555555555555"
		devB = "11111111-2222-4333-8444-555555555556"
	)
	content := []byte(`{"base_currency":"EUR"}`)
	in := mirrorenv.SealInput{
		InstallationID: inst, Version: 2, CreatedAtMs: 1, Minor: 1, Content: content,
		Recipients: []mirrorenv.BrowserKey{{DeviceID: devA, PublicKey: a.PublicKey().Bytes()}, {DeviceID: devB, PublicKey: b.PublicKey().Bytes()}},
	}
	f := Fixed{Ephemeral: map[string][]byte{devA: scalar(50), devB: scalar(51)}}
	copy(f.ContentKey[:], scalar(60))
	copy(f.Nonce[:], scalar(61))
	env1, err := Seal(in, f, phone)
	if err != nil {
		t.Fatal(err)
	}
	env2, _ := Seal(in, f, phone)
	if !bytes.Equal(env1, env2) {
		t.Error("fixed inputs must give identical envelopes (RFC 6979 signature included)")
	}
	// The verification half of mirrorenv accepts it, and crypto/hpke opens both recipients' wraps.
	pins := mirrorenv.Pins{InstallationID: inst, PhoneSigningPublicKey: phonePub}
	h, err := mirrorenv.VerifyForStore(env1, pins)
	if err != nil {
		t.Fatal(err)
	}
	instBytes, _ := specenc.UUIDBytes(inst)
	for _, r := range h.Recipients {
		key := a
		if r.BrowserDeviceID == devB {
			key = b
		}
		got, err := mirrorenv.Unwrap(r.Enc, r.WrappedKey, mirrorenv.KeyAAD(instBytes, 2, r.BrowserRecipientKeyID), key)
		if err != nil || !bytes.Equal(got, f.ContentKey[:]) {
			t.Errorf("%s: unwrap: %v", r.BrowserDeviceID, err)
		}
	}
	// A missing ephemeral key is an error, not a silent random one.
	delete(f.Ephemeral, devB)
	if _, err := Seal(in, f, phone); err == nil {
		t.Error("missing ephemeral key accepted")
	}
}
