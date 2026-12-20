package mirrorenv

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

const (
	installation = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	deviceA      = "11111111-2222-4333-8444-555555555555"
	deviceB      = "11111111-2222-4333-8444-555555555556"
)

// rig holds a phone and two browsers.
type rig struct {
	phone     *ecdsa.PrivateKey
	phonePub  []byte
	a, b      *ecdh.PrivateKey
	pins      Pins
	selfA     Self
	selfB     Self
	recipient []BrowserKey
}

func newRig(t *testing.T) *rig {
	t.Helper()
	phone, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := phone.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}
	a, _ := ecdh.P256().GenerateKey(rand.Reader)
	b, _ := ecdh.P256().GenerateKey(rand.Reader)
	r := &rig{phone: phone, phonePub: pub, a: a, b: b}
	r.pins = Pins{InstallationID: installation, PhoneSigningPublicKey: pub}
	r.selfA = Self{DeviceID: deviceA, RecipientKey: a}
	r.selfB = Self{DeviceID: deviceB, RecipientKey: b}
	r.recipient = []BrowserKey{{deviceA, a.PublicKey().Bytes()}, {deviceB, b.PublicKey().Bytes()}}

	return r
}

// mirrorJSON builds the fixture as mirror-shaped content of the given minor. This package does not
// parse content (step 11 is mirrorschema.OpenEnvelope), so the anchors are left empty.
func mirrorJSON(t *testing.T, minor int) []byte {
	t.Helper()
	led, err := ledgerfixture.Build()
	if err != nil {
		t.Fatal(err)
	}
	tables := map[string]any{
		"user_accounts": led.UserAccounts, "categories": led.Categories, "payees": led.Payees,
		"transactions": led.Transactions, "transaction_split_legs": led.TransactionSplitLegs,
		"ledger_accounts": led.LedgerAccounts, "ledger_entries": led.LedgerEntries, "tags": led.Tags,
		"transaction_tags": led.TransactionTags,
	}
	if minor >= 1 {
		tables["receipts"], tables["receipt_lines"], tables["receipt_product_memories"] =
			led.Receipts, led.ReceiptLines, led.ReceiptProductMemories
	}
	months := []string{"2026-07", "2026-08", "2026-09", "2026-10"}
	doc := map[string]any{
		"base_currency": "EUR", "interface_language": "en", "tables": tables,
		"anchors": map[string]any{"months": months, "account_balances": []any{}, "category_months": []any{}},
	}
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}

	return out
}

func (r *rig) input(content []byte, version int64, minor int) SealInput {
	return SealInput{
		InstallationID: installation, Version: version, CreatedAtMs: 1_790_000_000_000, Minor: minor,
		Recipients: r.recipient, Content: content,
	}
}

func (r *rig) seal(t *testing.T, content []byte, version int64, minor int) []byte {
	t.Helper()
	env, err := Seal(r.input(content, version, minor), r.phone)
	if err != nil {
		t.Fatal(err)
	}

	return env
}

// craft builds a validly signed envelope around arbitrary compressed bytes, with the header
// adjusted by edit. It lets a test reach any step without relying on Seal's checks.
func (r *rig) craft(t *testing.T, compressed []byte, contentLength int64, edit func(*Header)) []byte {
	t.Helper()
	var key [32]byte
	var nonce [12]byte
	_, _ = rand.Read(key[:])
	_, _ = rand.Read(nonce[:])
	inst, _ := specenc.UUIDBytes(installation)
	h := Header{
		ContentLength: contentLength, CreatedAtMs: 1, InstallationID: installation, SchemaMajor: 1, SchemaMinor: 1,
		Nonce: nonce[:], PhoneSigningKeyID: keyID(r.phonePub), Protocol: Protocol, V: 1, Version: 5,
	}
	for _, bk := range r.recipient {
		id := specenc.KeyID(bk.PublicKey)
		enc, wrapped, err := HPKEWrap(key[:], KeyAAD(inst, 5, id[:]), bk)
		if err != nil {
			t.Fatal(err)
		}
		h.Recipients = append(h.Recipients, Recipient{bk.DeviceID, id[:], enc, wrapped})
	}
	sortRecipients(h.Recipients)
	if edit != nil {
		edit(&h)
	}
	header := EncodeHeader(h)

	return r.resign(t, header, encrypt(t, key[:], nonce[:], compressed, header))
}

func keyID(pub []byte) []byte { id := specenc.KeyID(pub); return id[:] }

func sortRecipients(rs []Recipient) {
	for i := 1; i < len(rs); i++ {
		for j := i; j > 0 && specenc.EncodeB64(rs[j].BrowserRecipientKeyID) < specenc.EncodeB64(rs[j-1].BrowserRecipientKeyID); j-- {
			rs[j], rs[j-1] = rs[j-1], rs[j]
		}
	}
}

func encrypt(t *testing.T, key, nonce, plaintext, header []byte) []byte {
	t.Helper()
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)

	return gcm.Seal(nil, nonce, plaintext, contentAAD(header))
}

// resign assembles header and ciphertext and signs them with the phone key.
func (r *rig) resign(t *testing.T, header, ciphertext []byte) []byte {
	t.Helper()
	unsigned := assemble(header, ciphertext, make([]byte, signatureLength))
	sig, err := SignRaw(r.phone, signedBytes(unsigned))
	if err != nil {
		t.Fatal(err)
	}

	return assemble(header, ciphertext, sig)
}

// withHeader replaces the header of env with raw bytes and re-signs, keeping the ciphertext.
func (r *rig) withHeader(t *testing.T, env, header []byte) []byte {
	t.Helper()
	p, err := split(env)
	if err != nil {
		t.Fatal(err)
	}

	return r.resign(t, header, p.ciphertext)
}

func code(err error) string { return specenc.CodeOf(err) }
