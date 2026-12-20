package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"encoding/binary"
	"encoding/hex"
	"fmt"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv/fixedseal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// This file builds envelopes without calling mirrorenv.Seal. It uses mirrorenv only for the header
// encoder, deflate and the key-wrap constants, and spells out the layout, the content AAD and the
// signed bytes itself, so that the vectors do not depend on the code they test for those parts.

// envBuild describes one envelope. Zero values mean "the normal thing".
type envBuild struct {
	k             *keys
	content       []byte
	version       int64
	minor         int64
	createdAt     int64
	recipients    []string // browser names, in any order; the header sorts them
	contentKey    []byte
	nonce         []byte
	wrapVersion   int64 // the version in the key wrap AAD, if different from version
	cipherKey     []byte
	compressed    []byte // replaces the deflated content
	contentLength int64  // replaces len(content)
	headerEdit    func(*mirrorenv.Header)
	headerText    func(string) string // edits the canonical header text
	aadHeader     []byte              // the header bytes used as AAD, if different from the real one
	cipherEdit    func([]byte) []byte // edits the ciphertext before signing
	signer        *ecdsa.PrivateKey
	envEdit       func([]byte) []byte // edits the finished envelope (after signing)
}

// built is the result, with the pieces that valid cases publish.
type built struct {
	envelope   []byte
	header     []byte
	ciphertext []byte
	signature  []byte
	wraps      map[string]wrapInfo
}

type wrapInfo struct {
	EphemeralHex string `json:"ephemeral_private_scalar_hex"`
	KeyID        string `json:"browser_recipient_key_id"`
	AADHex       string `json:"key_wrap_aad_hex"`
	DeviceID     string `json:"browser_device_id"`
}

func (b envBuild) withDefaults() envBuild {
	if b.version == 0 {
		b.version = 5
	}
	if b.createdAt == 0 {
		b.createdAt = baseTime
	}
	if b.contentKey == nil {
		b.contentKey = scalar("content key")
	}
	if b.nonce == nil {
		b.nonce = scalar("content nonce")[:12]
	}
	if b.cipherKey == nil {
		b.cipherKey = b.contentKey
	}
	if b.wrapVersion == 0 {
		b.wrapVersion = b.version
	}
	if b.contentLength == 0 {
		b.contentLength = int64(len(b.content))
	}
	if b.signer == nil {
		b.signer = b.k.phoneSigning.ecdsaKey()
	}
	if b.recipients == nil {
		b.recipients = []string{"A", "B"}
	}

	return b
}

func contentAAD(header []byte) []byte {
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(len(header))) //nolint:gosec // headers are small

	return specenc.Concat([]byte(mirrorenv.DomainContent), n[:], header)
}

func assemble(header, ciphertext, signature []byte) []byte {
	var h, c [4]byte
	binary.BigEndian.PutUint32(h[:], uint32(len(header)))     //nolint:gosec // bounded by the cases
	binary.BigEndian.PutUint32(c[:], uint32(len(ciphertext))) //nolint:gosec // bounded by the cases

	return specenc.Concat([]byte(mirrorenv.Magic), h[:], header, c[:], ciphertext, signature)
}

func signEnvelope(signer *ecdsa.PrivateKey, header, ciphertext []byte) ([]byte, error) {
	unsigned := assemble(header, ciphertext, make([]byte, 64))
	signed := specenc.Concat([]byte(mirrorenv.DomainSig), unsigned[len(mirrorenv.Magic):len(unsigned)-64])

	return mirrorenv.SignRaw(signer, signed)
}

func (b envBuild) build() (*built, error) {
	b = b.withDefaults()
	inst, _ := specenc.UUIDBytes(installationID)
	h := mirrorenv.Header{
		ContentLength: b.contentLength, CreatedAtMs: b.createdAt, InstallationID: installationID, SchemaMajor: 1, SchemaMinor: b.minor,
		Nonce: b.nonce, PhoneSigningKeyID: keyIDBytes(b.k.phoneSigning), Protocol: mirrorenv.Protocol, V: 1, Version: b.version,
	}
	out := &built{wraps: map[string]wrapInfo{}}
	for _, name := range b.recipients {
		bk := b.k.browsers[name]
		id := specenc.KeyID(bk.Recipient.pub)
		aad := mirrorenv.KeyAAD(inst, uint64(b.wrapVersion), id[:]) //nolint:gosec // versions are positive
		ephemeral := scalar("ephemeral " + name)
		res, err := fixedseal.Wrap(ephemeral, bk.Recipient.pub, mirrorenv.KeyInfo(), aad, b.contentKey)
		if err != nil {
			return nil, err
		}
		h.Recipients = append(h.Recipients, mirrorenv.Recipient{BrowserDeviceID: bk.DeviceID, BrowserRecipientKeyID: id[:], Enc: res.PkE, WrappedKey: res.Ciphertext})
		out.wraps[name] = wrapInfo{hex.EncodeToString(ephemeral), specenc.EncodeB64(id[:]), hex.EncodeToString(aad), bk.DeviceID}
	}
	sortRecipients(h.Recipients)
	if b.headerEdit != nil {
		b.headerEdit(&h)
	}
	header := mirrorenv.EncodeHeader(h)
	if b.headerText != nil {
		header = []byte(b.headerText(string(header)))
	}
	compressed := b.compressed
	if compressed == nil {
		var err error
		if compressed, err = mirrorenv.Deflate(b.content); err != nil {
			return nil, err
		}
	}
	block, err := aes.NewCipher(b.cipherKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	aadHeader := header
	if b.aadHeader != nil {
		aadHeader = b.aadHeader
	}
	ciphertext := gcm.Seal(nil, b.nonce, compressed, contentAAD(aadHeader))
	if b.cipherEdit != nil {
		ciphertext = b.cipherEdit(ciphertext)
	}
	signature, err := signEnvelope(b.signer, header, ciphertext)
	if err != nil {
		return nil, err
	}
	out.header, out.ciphertext, out.signature = header, ciphertext, signature
	out.envelope = assemble(header, ciphertext, signature)
	if b.envEdit != nil {
		out.envelope = b.envEdit(out.envelope)
	}

	return out, nil
}

func keyIDBytes(p keyPair) []byte {
	id := specenc.KeyID(p.pub)

	return id[:]
}

func sortRecipients(rs []mirrorenv.Recipient) {
	for i := 1; i < len(rs); i++ {
		for j := i; j > 0 && specenc.EncodeB64(rs[j].BrowserRecipientKeyID) < specenc.EncodeB64(rs[j-1].BrowserRecipientKeyID); j-- {
			rs[j], rs[j-1] = rs[j-1], rs[j]
		}
	}
}

func mustBuild(b envBuild) *built {
	r, err := b.build()
	if err != nil {
		panic(fmt.Sprintf("vectorgen: %v", err))
	}

	return r
}
