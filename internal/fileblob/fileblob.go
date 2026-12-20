// Package fileblob implements the file body of spec/inbox.md part 7.2 and the phone's checks of
// part 7.3: sealing a file dropped on the website for its item, and opening a body as the phone
// does. It is the Go reference for the browser and the phone, and phonesim uses it. The server reads
// nothing inside a body (D1), so lnweb never links this package; a test in cmd/lnweb keeps it out.
package fileblob

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Domain strings of the file body (spec/conventions.md section 10).
const (
	Magic     = "LNWEBFV1"
	DomainAAD = "LNWEB-FILE-AAD-v1"
)

// Sizes of spec/inbox.md part 7.
const (
	KeySize     = 32
	NonceSize   = 12
	TagSize     = 16
	MaxSize     = 16 << 20                 // the largest file, 16,777,216 bytes
	Overhead    = len(Magic) + TagSize     // a body is the file plus 24 bytes
	MinBodySize = len(Magic) + 1 + TagSize // a one-byte file
	MaxBodySize = MaxSize + Overhead       // 16,777,240 bytes
	pdfMagic    = "%PDF-"
)

// The two media types a file.import proposal names.
const (
	MediaPDF = "application/pdf"
	MediaCSV = "text/csv"
)

// The ledger reasons of the body checks (spec/inbox.md part 4).
const (
	ReasonMissing = "file_missing"
	ReasonInvalid = "file_invalid"
)

// The checks of spec/inbox.md part 7.3, in their order. The first failure wins.
const (
	StepPresent = 1 + iota
	StepFraming
	StepHash
	StepOpen
	StepLength
	StepContent
)

// Params are the members of a file.import proposal that open its body.
type Params struct {
	MediaType  string
	Size       int64
	Key        []byte
	Nonce      []byte
	BodySHA256 []byte
}

// Sealed is a sealed body and the members its proposal carries.
type Sealed struct {
	Body   []byte
	Params Params
}

// Rejection is a failed check of part 7.3: the step that failed and the reason the phone records.
type Rejection struct {
	Step   int
	Reason string
	detail string
}

func (r *Rejection) Error() string {
	return fmt.Sprintf("fileblob: %s at check %d: %s", r.Reason, r.Step, r.detail)
}

func reject(step int, detail string) error {
	reason := ReasonInvalid
	if step == StepPresent {
		reason = ReasonMissing
	}

	return &Rejection{Step: step, Reason: reason, detail: detail}
}

// StepOf returns the failed check of a rejection, or 0 if err is not one.
func StepOf(err error) int {
	var r *Rejection
	if errors.As(err, &r) {
		return r.Step
	}

	return 0
}

// ReasonOf returns the reason of a rejection, or "" if err is not one.
func ReasonOf(err error) string {
	var r *Rejection
	if errors.As(err, &r) {
		return r.Reason
	}

	return ""
}

// AAD is ASCII(DomainAAD) || item_id as 36 ASCII bytes || installation_id as 16 raw bytes. It fails
// when either ID is not a protocol UUID.
func AAD(itemID, installationID string) ([]byte, error) {
	installation, ok := specenc.UUIDBytes(installationID)
	if !ok || !specenc.ValidUUID(itemID) {
		return nil, errors.New("fileblob: the item ID and the installation ID must be protocol UUIDs")
	}

	return specenc.Concat([]byte(DomainAAD), []byte(itemID), installation[:]), nil
}

// Seal seals a file for its item with a fresh random key and nonce, as a browser must for every
// file it sends. It checks the size and the media type, not the content: the browser decides the
// type from the file before it seals.
func Seal(plaintext []byte, mediaType, itemID, installationID string) (*Sealed, error) {
	key := make([]byte, KeySize)
	nonce := make([]byte, NonceSize)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}

	return SealFixed(plaintext, key, nonce, mediaType, itemID, installationID)
}

// SealFixed seals with a given key and nonce, for the vector generator and tests. A browser never
// reuses a key or a nonce, so production code calls Seal.
func SealFixed(plaintext, key, nonce []byte, mediaType, itemID, installationID string) (*Sealed, error) {
	if len(plaintext) < 1 || len(plaintext) > MaxSize {
		return nil, fmt.Errorf("fileblob: a file is 1 to %d bytes, not %d", MaxSize, len(plaintext))
	}
	if mediaType != MediaPDF && mediaType != MediaCSV {
		return nil, fmt.Errorf("fileblob: media type %q", mediaType)
	}
	aead, aad, err := setup(key, nonce, itemID, installationID)
	if err != nil {
		return nil, err
	}
	body := make([]byte, 0, len(plaintext)+Overhead)
	body = append(body, Magic...)
	body = aead.Seal(body, nonce, plaintext, aad)
	sum := sha256.Sum256(body)

	return &Sealed{Body: body, Params: Params{
		MediaType: mediaType, Size: int64(len(plaintext)), Key: bytes.Clone(key), Nonce: bytes.Clone(nonce), BodySHA256: sum[:],
	}}, nil
}

func setup(key, nonce []byte, itemID, installationID string) (cipher.AEAD, []byte, error) {
	if len(key) != KeySize || len(nonce) != NonceSize {
		return nil, nil, errors.New("fileblob: the key is 32 bytes and the nonce 12")
	}
	aad, err := AAD(itemID, installationID)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, nil, err
	}
	aead, err := cipher.NewGCM(block) // 12-byte nonce, 16-byte tag
	if err != nil {
		return nil, nil, err
	}

	return aead, aad, nil
}

// Open runs the six checks of spec/inbox.md part 7.3 on what the server answered and returns the
// file's bytes. found is false when the server answered 404 (no body). A failed check is a
// *Rejection; any other error means the params or the IDs are not those of a decoded proposal.
func Open(body []byte, found bool, p Params, itemID, installationID string) ([]byte, error) {
	if p.MediaType != MediaPDF && p.MediaType != MediaCSV || len(p.BodySHA256) != sha256.Size {
		return nil, errors.New("fileblob: the params are not those of a decoded proposal")
	}
	aead, aad, err := setup(p.Key, p.Nonce, itemID, installationID)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, reject(StepPresent, "the server has no body")
	}
	if len(body) < MinBodySize || len(body) > MaxBodySize || !bytes.HasPrefix(body, []byte(Magic)) {
		return nil, reject(StepFraming, "wrong length or magic")
	}
	if sum := sha256.Sum256(body); !bytes.Equal(sum[:], p.BodySHA256) {
		return nil, reject(StepHash, "body_sha256 differs")
	}
	plaintext, err := aead.Open(nil, p.Nonce, body[len(Magic):], aad)
	if err != nil {
		return nil, reject(StepOpen, "AES-GCM does not open")
	}
	if int64(len(plaintext)) != p.Size {
		return nil, reject(StepLength, "the file is not size bytes")
	}
	if p.MediaType == MediaPDF && !bytes.HasPrefix(plaintext, []byte(pdfMagic)) {
		return nil, reject(StepContent, "a PDF starts with %PDF-")
	}

	return plaintext, nil
}

// Readings of a CSV file.
const (
	ReadingUTF8   = "utf-8"
	ReadingLatin1 = "latin-1"
)

// CSVText reads a CSV file as the phone's CSV import does (spec/inbox.md part 7.3, check 6): as
// UTF-8 when it is well-formed UTF-8, and otherwise as ISO 8859-1, which every byte sequence is. The
// text keeps a leading byte order mark; dropping it is the import's business.
func CSVText(plaintext []byte) (text, reading string) {
	if utf8.Valid(plaintext) {
		return string(plaintext), ReadingUTF8
	}
	var b strings.Builder
	b.Grow(len(plaintext) * 2)
	for _, c := range plaintext {
		b.WriteRune(rune(c))
	}

	return b.String(), ReadingLatin1
}
