// Package mirrorenv implements spec/envelope.md: the envelope layout, the canonical header, the
// HPKE key wrap, the content, the signature and validation steps 1 to 10. Step 11, the mirror
// content, lives in internal/mirrorschema, which imports this package. This package must not import
// it, so that a server linking mirrorenv carries no content parser (D1).
package mirrorenv

import (
	"bytes"
	"regexp"
	"sort"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Fixed values of envelope v1.
const (
	Magic           = "LNWEBMV1"
	Protocol        = "ln-web-mirror"
	MaxHeader       = 16 * 1024
	MaxCiphertext   = 16 << 20
	MaxContent      = 64 << 20
	MaxRecipients   = 16
	MaxMinor        = 1000
	signatureLength = 64
	minCiphertext   = 17

	DomainKey     = "LNWEB-MIRROR-KEY-v1"
	DomainKeyAAD  = "LNWEB-MIRROR-KEY-AAD-v1"
	DomainContent = "LNWEB-MIRROR-CONTENT-v1"
	DomainSig     = "LNWEB-MIRROR-SIG-v1"
)

// Error codes of spec/envelope.md.
const (
	CodeEnvelopeMalformed    = "envelope.malformed"
	CodeHeaderMalformed      = "header.malformed"
	CodeHeaderNotCanonical   = "header.not_canonical"
	CodeHeaderUnsupported    = "header.unsupported"
	CodeWrongInstallation    = "header.wrong_installation"
	CodeWrongPhoneKey        = "header.wrong_phone_key"
	CodeSignatureInvalid     = "signature.invalid"
	CodeVersionRollback      = "version.rollback"
	CodeVersionReplay        = "version.replay"
	CodeRecipientMissing     = "recipient.missing"
	CodeRecipientOpenFailed  = "recipient.open_failed"
	CodeContentOpenFailed    = "content.open_failed"
	CodeContentInflateFailed = "content.inflate_failed"
	CodeContentLengthMiss    = "content.length_mismatch"
)

// Recipient is one entry of the header's recipients.
type Recipient struct {
	BrowserDeviceID       string
	BrowserRecipientKeyID []byte // 32 bytes
	Enc                   []byte // 65 bytes
	WrappedKey            []byte // 48 bytes
}

// Header is the envelope header.
type Header struct {
	ContentLength     int64
	CreatedAtMs       int64
	InstallationID    string
	SchemaMajor       int64
	SchemaMinor       int64
	Nonce             []byte // 12 bytes
	PhoneSigningKeyID []byte // 32 bytes
	Protocol          string
	Recipients        []Recipient
	V                 int64
	Version           int64
}

func (r Recipient) encode() []byte {
	return new(specenc.ObjectBuilder).
		Str("browser_device_id", r.BrowserDeviceID).
		Str("browser_recipient_key_id", specenc.EncodeB64(r.BrowserRecipientKeyID)).
		Str("enc", specenc.EncodeB64(r.Enc)).
		Str("wrapped_key", specenc.EncodeB64(r.WrappedKey)).Bytes()
}

// EncodeHeader writes the canonical header: members in ASCII byte order, compact, minimal
// integers. It builds the bytes by hand and does not sort or validate; ParseHeader does.
func EncodeHeader(h Header) []byte {
	recipients := []byte{'['}
	for i, r := range h.Recipients {
		if i > 0 {
			recipients = append(recipients, ',')
		}
		recipients = append(recipients, r.encode()...)
	}
	recipients = append(recipients, ']')

	return new(specenc.ObjectBuilder).
		Int("content_length", h.ContentLength).
		Int("created_at_ms", h.CreatedAtMs).
		Str("installation_id", h.InstallationID).
		Int("mirror_schema_major", h.SchemaMajor).
		Int("mirror_schema_minor", h.SchemaMinor).
		Str("nonce", specenc.EncodeB64(h.Nonce)).
		Str("phone_signing_key_id", specenc.EncodeB64(h.PhoneSigningKeyID)).
		Str("protocol", h.Protocol).
		Raw("recipients", recipients).
		Int("v", h.V).
		Int("version", h.Version).Bytes()
}

var protocolFormat = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)

func malformed(format string, args ...any) error {
	return specenc.Errorf(CodeHeaderMalformed, format, args...)
}

var headerMembers = []string{
	"content_length", "created_at_ms", "installation_id", "mirror_schema_major", "mirror_schema_minor", "nonce",
	"phone_signing_key_id", "protocol", "recipients", "v", "version",
}

// ParseHeader runs step 2 of the validation order in its two phases. Phase (a) parses, with the
// last occurrence of a duplicate winning, and checks the member set, types and formats
// (header.malformed). Phase (b) re-encodes and compares (header.not_canonical), and a duplicate
// member waits for it. It checks the format of v, mirror_schema_major and protocol but not their
// values; CheckSupported does that (step 3).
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
	if !sort.SliceIsSorted(h.Recipients, func(i, j int) bool {
		return specenc.EncodeB64(h.Recipients[i].BrowserRecipientKeyID) < specenc.EncodeB64(h.Recipients[j].BrowserRecipientKeyID)
	}) {
		return nil, specenc.Errorf(CodeHeaderNotCanonical, "recipients are not sorted")
	}

	return h, nil
}

func readInt(v specenc.Value, name string, lo, hi int64) (int64, error) {
	m, _ := v.Get(name)
	n, ok := m.Int()
	if !ok || n < lo || n > hi {
		return 0, malformed("%s", name)
	}

	return n, nil
}

func readStr(v specenc.Value, name string) (string, error) {
	m, _ := v.Get(name)
	if m.Kind != specenc.String {
		return "", malformed("%s is not a string", name)
	}

	return m.Str, nil
}

func readBin(v specenc.Value, name string, n int) ([]byte, error) {
	s, err := readStr(v, name)
	if err != nil {
		return nil, err
	}
	b, ok := specenc.DecodeB64(s, n)
	if !ok {
		return nil, malformed("%s: not canonical base64url of %d bytes", name, n)
	}

	return b, nil
}

func readHeader(v specenc.Value) (*Header, error) {
	var h Header
	var err error
	steps := []func() error{
		func() (e error) { h.ContentLength, e = readInt(v, "content_length", 2, MaxContent); return },
		func() (e error) {
			h.CreatedAtMs, e = readInt(v, "created_at_ms", 0, specenc.MaxIntegerMagnitude)
			return
		},
		func() (e error) {
			if h.InstallationID, e = readStr(v, "installation_id"); e == nil && !specenc.ValidUUID(h.InstallationID) {
				e = malformed("installation_id")
			}

			return
		},
		func() (e error) {
			h.SchemaMajor, e = readInt(v, "mirror_schema_major", 1, specenc.MaxIntegerMagnitude)

			return
		},
		func() (e error) { h.SchemaMinor, e = readInt(v, "mirror_schema_minor", 0, MaxMinor); return },
		func() (e error) { h.Nonce, e = readBin(v, "nonce", 12); return },
		func() (e error) { h.PhoneSigningKeyID, e = readBin(v, "phone_signing_key_id", 32); return },
		func() (e error) {
			if h.Protocol, e = readStr(v, "protocol"); e == nil && !protocolFormat.MatchString(h.Protocol) {
				e = malformed("protocol")
			}

			return
		},
		func() (e error) { h.Recipients, e = readRecipients(v); return },
		func() (e error) { h.V, e = readInt(v, "v", 1, specenc.MaxIntegerMagnitude); return },
		func() (e error) { h.Version, e = readInt(v, "version", 1, specenc.MaxIntegerMagnitude); return },
	}
	for _, step := range steps {
		if err = step(); err != nil {
			return nil, err
		}
	}

	return &h, nil
}

func readRecipients(v specenc.Value) ([]Recipient, error) {
	arr, _ := v.Get("recipients")
	if arr.Kind != specenc.Array || len(arr.Arr) < 1 || len(arr.Arr) > MaxRecipients {
		return nil, malformed("recipients: want 1 to %d objects", MaxRecipients)
	}
	keys := map[string]bool{}
	devices := map[string]bool{}
	out := make([]Recipient, 0, len(arr.Arr))
	for i, e := range arr.Arr {
		if !e.HasExactly("browser_device_id", "browser_recipient_key_id", "enc", "wrapped_key") {
			return nil, malformed("recipients[%d]: wrong member set", i)
		}
		var r Recipient
		var err error
		if r.BrowserDeviceID, err = readStr(e, "browser_device_id"); err != nil {
			return nil, err
		}
		if !specenc.ValidUUID(r.BrowserDeviceID) {
			return nil, malformed("recipients[%d].browser_device_id", i)
		}
		if r.BrowserRecipientKeyID, err = readBin(e, "browser_recipient_key_id", 32); err != nil {
			return nil, err
		}
		if r.Enc, err = readBin(e, "enc", 65); err != nil {
			return nil, err
		}
		if r.WrappedKey, err = readBin(e, "wrapped_key", 48); err != nil {
			return nil, err
		}
		id := string(r.BrowserRecipientKeyID)
		if keys[id] || devices[r.BrowserDeviceID] {
			return nil, malformed("recipients[%d]: duplicate key ID or device ID", i)
		}
		keys[id], devices[r.BrowserDeviceID] = true, true
		out = append(out, r)
	}

	return out, nil
}

// CheckSupported is step 3: v, protocol and mirror_schema_major must be supported values.
func CheckSupported(h *Header) error {
	if h.V != 1 || h.Protocol != Protocol || h.SchemaMajor != 1 {
		return specenc.Errorf(CodeHeaderUnsupported, "unsupported v, protocol or major version")
	}

	return nil
}
