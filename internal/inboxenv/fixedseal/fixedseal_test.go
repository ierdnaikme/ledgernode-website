package fixedseal_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv/fixedseal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

const (
	installationID = "11111111-2222-4333-8444-555555555555"
	deviceID       = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
)

// A fixed-seal item opens with crypto/hpke (inboxenv.Open uses it), which cross-checks the
// hand-written RFC 9180 key schedule, and two runs give the same bytes.
func TestFixedSealOpensWithCryptoHPKE(t *testing.T) {
	inbox, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signingKey, _ := signer.PublicKey.Bytes()
	ephemeral := bytes.Repeat([]byte{0x42}, 32)
	in := inboxenv.SealInput{
		InstallationID: installationID, ItemID: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", BrowserDeviceID: deviceID,
		CreatedAtMs: 1762700000000, PhoneInboxPublicKey: inbox.PublicKey().Bytes(), Proposal: []byte(`{"v":1}`),
	}
	first, err := fixedseal.Seal(in, ephemeral, signer)
	if err != nil {
		t.Fatal(err)
	}
	second, err := fixedseal.Seal(in, ephemeral, signer)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, second) {
		t.Error("two runs differ")
	}
	pins := inboxenv.Pins{InstallationID: installationID, PhoneInboxPublicKey: inbox.PublicKey().Bytes()}
	browsers := inboxenv.SingleBrowser(inboxenv.Browser{DeviceID: deviceID, SigningPublicKey: signingKey})
	opened, err := inboxenv.Open(first, pins, browsers, inbox)
	if err != nil {
		t.Fatal(err)
	}
	if string(opened.Proposal) != `{"v":1}` {
		t.Errorf("proposal = %s", opened.Proposal)
	}
	priv, _ := ecdh.P256().NewPrivateKey(ephemeral)
	if !bytes.Equal(opened.Header.Enc, priv.PublicKey().Bytes()) {
		t.Error("enc is not the fixed ephemeral public key")
	}
	// Another ephemeral key gives other bytes that open too.
	other, err := fixedseal.Seal(in, bytes.Repeat([]byte{0x43}, 32), signer)
	if err != nil || bytes.Equal(other, first) {
		t.Fatalf("other ephemeral: %v", err)
	}
	if _, err := inboxenv.Open(other, pins, browsers, inbox); err != nil {
		t.Fatal(err)
	}
	if _, ok := specenc.UUIDBytes(opened.Header.ItemID); !ok {
		t.Error("item ID")
	}
	if _, err := fixedseal.Seal(in, []byte("short"), signer); err == nil {
		t.Error("a short ephemeral key was accepted")
	}
}
