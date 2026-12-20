// Package inboxenv implements spec/inbox.md part 1: the inbox item layout, the canonical header,
// the HPKE sealing of a proposal to the phone's inbox key, the browser's signature and validation
// steps 1 to 6. Step 7, the proposal, lives in internal/proposal. This package must not import it,
// so that a server linking inboxenv carries no proposal parser (D1). The server runs steps 1 to 5
// (VerifyForStore). The phone runs steps 1 to 6 (Open).
package inboxenv

import (
	"bytes"
	"encoding/binary"
	"regexp"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Fixed values of inbox item v1.
const (
	Magic         = "LNWEBIV1"
	Protocol      = "ln-web-inbox"
	MaxHeader     = 2048
	MinProposal   = 2
	MaxProposal   = 8192
	MaxCiphertext = MaxProposal + 16
	MaxItem       = len(Magic) + 4 + MaxHeader + 4 + MaxCiphertext + signatureLength

	minCiphertext   = MinProposal + 16
	signatureLength = 64

	DomainInfo = "LNWEB-INBOX-v1"
	DomainAAD  = "LNWEB-INBOX-AAD-v1"
	DomainSig  = "LNWEB-INBOX-SIG-v1"

	// DomainOutboxInfo and DomainOutboxAAD seal the browser's own copy of a proposal (spec/web-pair.md,
	// part 3).
	DomainOutboxInfo = "LNWEB-OUTBOX-v1"
	DomainOutboxAAD  = "LNWEB-OUTBOX-AAD-v1"
)

// Error codes of spec/inbox.md, section 1.4. Codes the envelope shares keep its constants.
const (
	CodeItemMalformed      = "item.malformed"
	CodeHeaderMalformed    = mirrorenv.CodeHeaderMalformed
	CodeHeaderNotCanonical = mirrorenv.CodeHeaderNotCanonical
	CodeHeaderUnsupported  = mirrorenv.CodeHeaderUnsupported
	CodeWrongInstallation  = mirrorenv.CodeWrongInstallation
	CodeWrongPhoneKey      = mirrorenv.CodeWrongPhoneKey
	CodeUnknownBrowser     = "header.unknown_browser"
	CodeSignatureInvalid   = mirrorenv.CodeSignatureInvalid
	CodeContentOpenFailed  = mirrorenv.CodeContentOpenFailed
)

// Header is the item header.
type Header struct {
	BrowserDeviceID     string
	BrowserSigningKeyID []byte // 32 bytes
	CreatedAtMs         int64
	Enc                 []byte // 65 bytes
	InstallationID      string
	ItemID              string
	PhoneInboxKeyID     []byte // 32 bytes
	Protocol            string
	V                   int64
}

// EncodeHeader writes the canonical header: members in ASCII byte order, compact, minimal
// integers. It builds the bytes by hand and does not validate; ParseHeader does.
func EncodeHeader(h Header) []byte {
	return new(specenc.ObjectBuilder).
		Str("browser_device_id", h.BrowserDeviceID).
		Str("browser_signing_key_id", specenc.EncodeB64(h.BrowserSigningKeyID)).
		Int("created_at_ms", h.CreatedAtMs).
		Str("enc", specenc.EncodeB64(h.Enc)).
		Str("installation_id", h.InstallationID).
		Str("item_id", h.ItemID).
		Str("phone_inbox_key_id", specenc.EncodeB64(h.PhoneInboxKeyID)).
		Str("protocol", h.Protocol).
		Int("v", h.V).Bytes()
}

var (
	protocolFormat = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	headerMembers  = []string{
		"browser_device_id", "browser_signing_key_id", "created_at_ms", "enc", "installation_id", "item_id",
		"phone_inbox_key_id", "protocol", "v",
	}
)

func malformed(format string, args ...any) error {
	return specenc.Errorf(CodeHeaderMalformed, format, args...)
}

// ParseHeader runs step 2 in its two phases, exactly as mirrorenv.ParseHeader does. Phase (a)
// parses, with the last occurrence of a duplicate winning, and checks the member set, types and
// formats (header.malformed). Phase (b) re-encodes and compares (header.not_canonical), and a
// duplicate member waits for it. It checks the format of v and protocol but not their values;
// CheckSupported does that (step 3).
func ParseHeader(raw []byte) (*Header, error) {
	for _, b := range raw {
		if b >= 0x80 {
			return nil, malformed("not ASCII")
		}
	}
	v, err := specenc.ParseJSON(raw)
	if err != nil || v.Kind != specenc.Object {
		return nil, malformed("not a JSON object")
	}
	if !v.HasExactly(headerMembers...) {
		return nil, malformed("wrong member set")
	}
	h, err := readHeader(v)
	if err != nil {
		return nil, err
	}
	if v.HasDuplicates() {
		return nil, specenc.Errorf(CodeHeaderNotCanonical, "duplicate member")
	}
	if !bytes.Equal(EncodeHeader(*h), raw) {
		return nil, specenc.Errorf(CodeHeaderNotCanonical, "re-encoding differs")
	}

	return h, nil
}

func readHeader(v specenc.Value) (*Header, error) {
	var h Header
	var ok bool
	readUUID := func(name string, into *string) error {
		if *into, ok = v.StringMember(name); !ok || !specenc.ValidUUID(*into) {
			return malformed("%s", name)
		}

		return nil
	}
	readKeyID := func(name string, into *[]byte) error {
		if *into, ok = v.BinaryMember(name, 32); !ok {
			return malformed("%s: not canonical base64url of 32 bytes", name)
		}

		return nil
	}
	if err := readUUID("browser_device_id", &h.BrowserDeviceID); err != nil {
		return nil, err
	}
	if err := readKeyID("browser_signing_key_id", &h.BrowserSigningKeyID); err != nil {
		return nil, err
	}
	if h.CreatedAtMs, ok = v.IntMember("created_at_ms", 0, specenc.MaxIntegerMagnitude); !ok {
		return nil, malformed("created_at_ms")
	}
	if h.Enc, ok = v.BinaryMember("enc", 65); !ok {
		return nil, malformed("enc: not canonical base64url of 65 bytes")
	}
	if err := readUUID("installation_id", &h.InstallationID); err != nil {
		return nil, err
	}
	if err := readUUID("item_id", &h.ItemID); err != nil {
		return nil, err
	}
	if err := readKeyID("phone_inbox_key_id", &h.PhoneInboxKeyID); err != nil {
		return nil, err
	}
	if h.Protocol, ok = v.StringMember("protocol"); !ok || !protocolFormat.MatchString(h.Protocol) {
		return nil, malformed("protocol")
	}
	if h.V, ok = v.IntMember("v", 1, specenc.MaxIntegerMagnitude); !ok {
		return nil, malformed("v")
	}

	return &h, nil
}

// CheckSupported is step 3: v and protocol must be supported values.
func CheckSupported(h *Header) error {
	if h.V != 1 || h.Protocol != Protocol {
		return specenc.Errorf(CodeHeaderUnsupported, "unsupported v or protocol")
	}

	return nil
}

// parts are the three variable pieces of an item, as slices of the original bytes.
type parts struct {
	header, ciphertext, signature []byte
}

func itemError(format string, args ...any) error {
	return specenc.Errorf(CodeItemMalformed, format, args...)
}

// split is step 1: the magic, the length prefixes and the exact total length, with checked
// arithmetic before any slicing.
func split(item []byte) (parts, error) {
	var p parts
	if len(item) < len(Magic)+4+1+4+minCiphertext+signatureLength {
		return p, itemError("too short")
	}
	if string(item[:len(Magic)]) != Magic {
		return p, itemError("wrong magic")
	}
	off := len(Magic)
	h := uint64(binary.BigEndian.Uint32(item[off:]))
	off += 4
	if h < 1 || h > MaxHeader {
		return p, itemError("header length out of range")
	}
	// What remains after the header must still hold a length prefix, a ciphertext and a signature.
	if uint64(len(item)-off) < h+4+minCiphertext+signatureLength { //nolint:gosec // the difference is not negative
		return p, itemError("truncated header")
	}
	p.header = item[off : off+int(h)]
	off += int(h)
	c := uint64(binary.BigEndian.Uint32(item[off:]))
	off += 4
	if c < minCiphertext || c > MaxCiphertext {
		return p, itemError("ciphertext length out of range")
	}
	if uint64(len(item)-off) != c+signatureLength { //nolint:gosec // the difference is not negative
		return p, itemError("wrong total length")
	}
	p.ciphertext = item[off : off+int(c)]
	p.signature = item[off+int(c):]

	return p, nil
}

// Assemble joins the parts into an item: the magic, the two length prefixes, the header, the
// ciphertext and the signature. The vector generator uses it so that it does not repeat the layout.
func Assemble(header, ciphertext, signature []byte) []byte {
	var lenH, lenC [4]byte
	binary.BigEndian.PutUint32(lenH[:], uint32(len(header)))     //nolint:gosec // bounded by the callers
	binary.BigEndian.PutUint32(lenC[:], uint32(len(ciphertext))) //nolint:gosec // bounded by the callers

	return specenc.Concat([]byte(Magic), lenH[:], header, lenC[:], ciphertext, signature)
}

// ItemAAD is ASCII(DomainAAD) || uint32_be(H) || header.
func ItemAAD(header []byte) []byte {
	var lenH [4]byte
	binary.BigEndian.PutUint32(lenH[:], uint32(len(header))) //nolint:gosec // bounded by the callers

	return specenc.Concat([]byte(DomainAAD), lenH[:], header)
}

// SignedBytes returns the bytes the browser signs: ASCII(DomainSig) || item[8 : len-64], which
// covers both length prefixes, the header and the ciphertext exactly as they appear. The signature
// at the end of item is ignored.
func SignedBytes(item []byte) []byte {
	return specenc.Concat([]byte(DomainSig), item[len(Magic):len(item)-signatureLength])
}

// OutboxAAD is ASCII(DomainOutboxAAD) || item_id as 36 ASCII bytes || installation_id as 16 raw
// bytes, the AAD of the browser's own copy of a proposal. It is false when either ID is malformed.
func OutboxAAD(itemID, installationID string) ([]byte, bool) {
	installation, ok := specenc.UUIDBytes(installationID)
	if !ok || !specenc.ValidUUID(itemID) {
		return nil, false
	}

	return specenc.Concat([]byte(DomainOutboxAAD), []byte(itemID), installation[:]), true
}
