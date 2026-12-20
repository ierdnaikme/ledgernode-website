package mirrorenv

import (
	"encoding/binary"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// parts are the three variable pieces of an envelope, as slices of the original bytes.
type parts struct {
	header, ciphertext, signature []byte
}

func envelopeError(format string, args ...any) error {
	return specenc.Errorf(CodeEnvelopeMalformed, format, args...)
}

// split is step 1: the magic, the length prefixes and the exact total length, with checked
// arithmetic before any slicing.
func split(env []byte) (parts, error) {
	var p parts
	if len(env) < len(Magic)+4+1+4+minCiphertext+signatureLength {
		return p, envelopeError("too short")
	}
	if string(env[:len(Magic)]) != Magic {
		return p, envelopeError("wrong magic")
	}
	off := len(Magic)
	h := uint64(binary.BigEndian.Uint32(env[off:]))
	off += 4
	if h < 1 || h > MaxHeader {
		return p, envelopeError("header length out of range")
	}
	// What remains after the header must still hold a length prefix, a ciphertext and a signature.
	if uint64(len(env)-off) < h+4+minCiphertext+signatureLength { //nolint:gosec // the difference is not negative
		return p, envelopeError("truncated header")
	}
	p.header = env[off : off+int(h)]
	off += int(h)
	c := uint64(binary.BigEndian.Uint32(env[off:]))
	off += 4
	if c < minCiphertext || c > MaxCiphertext {
		return p, envelopeError("ciphertext length out of range")
	}
	if uint64(len(env)-off) != c+signatureLength { //nolint:gosec // the difference is not negative
		return p, envelopeError("wrong total length")
	}
	p.ciphertext = env[off : off+int(c)]
	p.signature = env[off+int(c):]

	return p, nil
}

// assemble joins the parts into an envelope.
func assemble(header, ciphertext, signature []byte) []byte {
	var lenH, lenC [4]byte
	binary.BigEndian.PutUint32(lenH[:], uint32(len(header)))     //nolint:gosec // bounded by the callers
	binary.BigEndian.PutUint32(lenC[:], uint32(len(ciphertext))) //nolint:gosec // bounded by the callers

	return specenc.Concat([]byte(Magic), lenH[:], header, lenC[:], ciphertext, signature)
}

// contentAAD is ASCII(DomainContent) || uint32_be(H) || header.
func contentAAD(header []byte) []byte {
	var lenH [4]byte
	binary.BigEndian.PutUint32(lenH[:], uint32(len(header))) //nolint:gosec // bounded by the callers

	return specenc.Concat([]byte(DomainContent), lenH[:], header)
}
