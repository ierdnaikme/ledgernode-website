package proposal

import (
	"github.com/ierdnaikme/ledgernode-website/internal/fileblob"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// KindFile is the proposal kind of Phase 3 Part B (spec/inbox.md part 7), at version 1: a file
// dropped on the website, for the phone to import.
const KindFile = "file.import"

// MaxFileName is the most Unicode scalar values a file's name has.
const MaxFileName = 255

var (
	fileTopMembers = []string{"file", "kind", "v"}
	fileMembers    = []string{"body_sha256", "key", "media_type", "name", "nonce", "size"}
)

// File is a decoded file.import: the file's name, type and size, and what opens its body.
type File struct {
	BodySHA256 []byte
	Key        []byte
	MediaType  string
	Name       string
	Nonce      []byte
	Size       int64
}

// Params are the members that open the file's body (spec/inbox.md part 7.3).
func (f *File) Params() fileblob.Params {
	return fileblob.Params{MediaType: f.MediaType, Size: f.Size, Key: f.Key, Nonce: f.Nonce, BodySHA256: f.BodySHA256}
}

// decodeFile reads a file.import v1 of part 7.1: the exact member sets, the formats (malformed),
// then the name's text rules (text_invalid).
func decodeFile(v specenc.Value) (*File, error) {
	if !v.HasExactly(fileTopMembers...) {
		return nil, malformed("wrong member set")
	}
	body, _ := v.Get("file")
	if !body.HasExactly(fileMembers...) {
		return nil, malformed("file: wrong member set")
	}
	var f File
	var ok bool
	if f.BodySHA256, ok = body.BinaryMember("body_sha256", 32); !ok {
		return nil, malformed("body_sha256")
	}
	if f.Key, ok = body.BinaryMember("key", fileblob.KeySize); !ok {
		return nil, malformed("key")
	}
	if f.Nonce, ok = body.BinaryMember("nonce", fileblob.NonceSize); !ok {
		return nil, malformed("nonce")
	}
	if f.MediaType, ok = body.StringMember("media_type"); !ok || f.MediaType != fileblob.MediaPDF && f.MediaType != fileblob.MediaCSV {
		return nil, malformed("media_type")
	}
	if f.Size, ok = body.IntMember("size", 1, fileblob.MaxSize); !ok {
		return nil, malformed("size")
	}
	if f.Name, ok = body.StringMember("name"); !ok {
		return nil, malformed("name")
	}
	if !validText(f.Name, MaxFileName) {
		return nil, reject(ReasonTextInvalid, "name")
	}

	return &f, nil
}

// MarshalFile writes a file.import proposal as compact JSON with members in ASCII order. It does
// not validate: DecodeProposal does.
func MarshalFile(f File) []byte {
	file := new(specenc.ObjectBuilder).
		Str("body_sha256", specenc.EncodeB64(f.BodySHA256)).
		Str("key", specenc.EncodeB64(f.Key)).
		Raw("media_type", quoted(f.MediaType)).
		Raw("name", quoted(f.Name)).
		Str("nonce", specenc.EncodeB64(f.Nonce)).
		Int("size", f.Size).Bytes()

	return new(specenc.ObjectBuilder).
		Raw("file", file).
		Raw("kind", quoted(KindFile)).
		Int("v", Version).Bytes()
}
