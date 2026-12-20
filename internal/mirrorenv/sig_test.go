package mirrorenv

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/asn1"
	"math/big"
	"testing"
)

func TestASN1AndRawConversion(t *testing.T) {
	small := func(r, s int64) []byte {
		der, err := asn1.Marshal(asn1Signature{big.NewInt(r), big.NewInt(s)})
		if err != nil {
			t.Fatal(err)
		}

		return der
	}
	// Short r and s: the DER form is a few bytes, the raw form is always 64.
	raw, err := ASN1ToRaw(small(1, 2))
	if err != nil || len(raw) != 64 || raw[31] != 1 || raw[63] != 2 || raw[0] != 0 || raw[32] != 0 {
		t.Fatalf("short r and s: %x %v", raw, err)
	}
	der, err := RawToASN1(raw)
	if err != nil || string(der) != string(small(1, 2)) {
		t.Fatalf("round trip: %x %v", der, err)
	}
	// High bits set: DER needs a leading zero byte, raw does not.
	n := elliptic.P256().Params().N
	big1 := new(big.Int).Sub(n, big.NewInt(1))
	if _, err = ASN1ToRaw(nil); err == nil {
		t.Error("empty DER accepted")
	}
	der, _ = asn1.Marshal(asn1Signature{big1, big1})
	raw, err = ASN1ToRaw(der)
	if err != nil || len(raw) != 64 || raw[0] != 0xff {
		t.Fatalf("high values: %x %v", raw, err)
	}
	back, err := RawToASN1(raw)
	if err != nil || string(back) != string(der) {
		t.Errorf("high round trip: %v", err)
	}
	// Rejections.
	zero := make([]byte, 64)
	order := make([]byte, 64)
	n.FillBytes(order[:32])
	big1.FillBytes(order[32:])
	for name, bad := range map[string][]byte{"zero": zero, "r = n": order, "short": raw[:63]} {
		if _, err := RawToASN1(bad); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if _, err := ASN1ToRaw(append(small(1, 2), 0)); err == nil {
		t.Error("trailing DER bytes accepted")
	}
	if _, err := ASN1ToRaw(small(-1, 2)); err == nil {
		t.Error("negative r accepted")
	}
}

func TestSignRawVerifiesAndIsDeterministic(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	pub, _ := key.PublicKey.Bytes()
	msg := []byte("LNWEB-MIRROR-SIG-v1 test message")
	sig1, err := SignRaw(key, msg)
	if err != nil {
		t.Fatal(err)
	}
	sig2, _ := SignRaw(key, msg)
	if string(sig1) != string(sig2) {
		t.Error("RFC 6979 signing must be deterministic")
	}
	if !VerifyRaw(pub, msg, sig1) || VerifyRaw(pub, append(msg, 'x'), sig1) {
		t.Fatal("verify")
	}
	// A high-S twin of the signature verifies too.
	n := elliptic.P256().Params().N
	s := new(big.Int).SetBytes(sig1[32:])
	twin := append([]byte(nil), sig1...)
	new(big.Int).Sub(n, s).FillBytes(twin[32:])
	if !VerifyRaw(pub, msg, twin) {
		t.Error("the other S must verify")
	}
	for i := 0; i < 64; i += 9 {
		flipped := append([]byte(nil), sig1...)
		flipped[i] ^= 1
		if VerifyRaw(pub, msg, flipped) {
			t.Errorf("bit flip at %d verified", i)
		}
	}
	if VerifyRaw(pub[:64], msg, sig1) || VerifyRaw(pub, msg, make([]byte, 64)) {
		t.Error("bad key or zero signature accepted")
	}
}
