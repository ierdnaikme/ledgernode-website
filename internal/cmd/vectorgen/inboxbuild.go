package main

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math/big"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv/fixedseal"
)

// This file builds inbox items. Unlike the envelope builder it takes the layout (Assemble,
// SignedBytes), the header encoder and the AAD from internal/inboxenv, and the HPKE key schedule
// from mirrorenv/fixedseal. The tests that consume the vectors are the independent check.

// uid makes a deterministic, lower-case, version 4 UUID for an inbox item.
func uid(key string) string { return strings.ToLower(mid("inbox", key)) }

var (
	itemA     = uid("item a")
	itemB     = uid("item b")
	itemOther = uid("item invalid")
	wrongID   = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef"
)

// Row keys of the mirror-1.1.json fixture, which the proposals refer to. selfCheck confirms that
// the fixture holds each of them.
const (
	accCurrent   = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2"
	accSavings   = "0A112BD6-C903-4135-9F01-B31AEEC0E050"
	accTravel    = "52967931-2CF4-4635-B0C4-19307CF80493"
	catGroceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9"
	catDining    = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78"
	catTransport = "CD35FB49-ABBA-43D8-A4BE-88A036DD8D62"
	catSalary    = "7CEFDA1F-8773-4E25-9AF4-D0D3D1493B55"
	payeeAlfa    = "1B676976-85C5-4E10-AD95-8673FF4B024F"
	tagHoliday   = "484C4459-1BA7-44A0-82B0-E7D21CF41727"
	tagWork      = "55429704-093B-4190-9B49-2D0CF5CC1C2E"
)

var fixtureKeys = []string{accCurrent, accSavings, accTravel, catGroceries, catDining, catTransport, catSalary, payeeAlfa, tagHoliday, tagWork}

// itemBuild describes one item. Zero values mean "the normal thing".
type itemBuild struct {
	k          *keys
	browser    string // browser name; default "A"
	itemID     string
	createdAt  int64
	proposal   []byte
	ephemeral  []byte
	to         *keyPair // the key the proposal is sealed to; default the phone's inbox key
	info, aad  []byte   // replace the HPKE info and AAD
	headerEdit func(*inboxenv.Header)
	headerText func(string) string
	signer     *ecdsa.PrivateKey
	cipherEdit func([]byte) []byte // edits the ciphertext before signing
	itemEdit   func([]byte) []byte // edits the finished item (after signing)
}

type itemParts struct {
	item, header, ciphertext, signature []byte
	hpke                                *fixedseal.Result
	info, aad                           []byte
}

func (b itemBuild) build() (*itemParts, error) {
	if b.browser == "" {
		b.browser = "A"
	}
	if b.itemID == "" {
		b.itemID = itemA
	}
	if b.createdAt == 0 {
		b.createdAt = baseTime
	}
	if b.ephemeral == nil {
		b.ephemeral = scalar("inbox ephemeral " + b.itemID)
	}
	if b.to == nil {
		b.to = &b.k.phoneInbox
	}
	if b.info == nil {
		b.info = []byte(inboxenv.DomainInfo)
	}
	bk := b.k.browsers[b.browser]
	if b.signer == nil {
		b.signer = bk.Signing.ecdsaKey()
	}
	ephemeral, err := ecdh.P256().NewPrivateKey(b.ephemeral)
	if err != nil {
		return nil, err
	}
	h := inboxenv.Header{
		BrowserDeviceID: bk.DeviceID, BrowserSigningKeyID: keyIDBytes(bk.Signing), CreatedAtMs: b.createdAt,
		Enc: ephemeral.PublicKey().Bytes(), InstallationID: installationID, ItemID: b.itemID,
		PhoneInboxKeyID: keyIDBytes(b.k.phoneInbox), Protocol: inboxenv.Protocol, V: 1,
	}
	if b.headerEdit != nil {
		b.headerEdit(&h)
	}
	header := inboxenv.EncodeHeader(h)
	if b.headerText != nil {
		header = []byte(b.headerText(string(header)))
	}
	aad := b.aad
	if aad == nil {
		aad = inboxenv.ItemAAD(header)
	}
	res, err := fixedseal.Wrap(b.ephemeral, b.to.pub, b.info, aad, b.proposal)
	if err != nil {
		return nil, err
	}
	ciphertext := res.Ciphertext
	if b.cipherEdit != nil {
		ciphertext = b.cipherEdit(append([]byte(nil), ciphertext...))
	}
	signature, err := mirrorenv.SignRaw(b.signer, inboxenv.SignedBytes(inboxenv.Assemble(header, ciphertext, make([]byte, 64))))
	if err != nil {
		return nil, err
	}
	out := &itemParts{header: header, ciphertext: ciphertext, signature: signature, hpke: res, info: b.info, aad: aad}
	out.item = inboxenv.Assemble(header, ciphertext, signature)
	if b.itemEdit != nil {
		out.item = b.itemEdit(append([]byte(nil), out.item...))
	}

	return out, nil
}

func mustBuildItem(b itemBuild) *itemParts {
	p, err := b.build()
	if err != nil {
		panic(fmt.Sprintf("vectorgen: %v", err))
	}

	return p
}

// setU32 overwrites four bytes of an item with a big-endian length.
func setU32(offset int, n uint32) func([]byte) []byte {
	return func(b []byte) []byte {
		binary.BigEndian.PutUint32(b[offset:], n)

		return b
	}
}

// highS replaces s of the trailing r || s signature with n - s, which is as valid as s.
func highS(item []byte) []byte {
	n := elliptic.P256().Params().N
	s := new(big.Int).SetBytes(item[len(item)-32:])
	s.Sub(n, s).FillBytes(item[len(item)-32:])

	return item
}

func hexOf(b []byte) string { return hex.EncodeToString(b) }

// itemIntermediates are the values a valid case publishes, so that an implementation can find the
// first step that disagrees.
func itemIntermediates(b itemBuild, p *itemParts) map[string]any {
	bk := b.k.browsers[b.browser]
	return map[string]any{
		"browser":                      b.browser,
		"ephemeral_private_scalar_hex": hexOf(b.ephemeral),
		"header_text":                  string(p.header),
		"header_length":                len(p.header),
		"hpke_info_hex":                hexOf(p.info),
		"hpke_aad_hex":                 hexOf(p.aad),
		"hpke_plaintext_hex":           hexOf(b.proposal),
		"hpke_enc_hex":                 hexOf(p.hpke.PkE),
		"hpke_dh_hex":                  hexOf(p.hpke.DH),
		"hpke_shared_secret_hex":       hexOf(p.hpke.SharedSecret),
		"hpke_key_hex":                 hexOf(p.hpke.Key),
		"hpke_base_nonce_hex":          hexOf(p.hpke.BaseNonce),
		"ciphertext_hex":               hexOf(p.ciphertext),
		"ciphertext_length":            len(p.ciphertext),
		"browser_signing_key_id":       bk.Signing.KeyID,
		"phone_inbox_key_id":           b.k.phoneInbox.KeyID,
		"signed_bytes_hex":             hexOf(inboxenv.SignedBytes(p.item)),
		"signature_hex":                hexOf(p.signature),
		"item_length":                  len(p.item),
	}
}
