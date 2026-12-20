package mirrorenv

import (
	"bytes"
	"compress/flate"
	"errors"
	"io"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Deflate compresses with raw DEFLATE (RFC 1951).
func Deflate(data []byte) ([]byte, error) {
	var buf bytes.Buffer
	w, err := flate.NewWriter(&buf, flate.DefaultCompression)
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(data); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}

	return buf.Bytes(), nil
}

// Inflate decompresses exactly one complete raw DEFLATE stream whose output must be
// contentLength bytes. It never reads more than contentLength + 1 bytes of output. Output that
// reaches contentLength + 1 is content.length_mismatch even if the stream would fail later. A bad
// stream, a stream that ends before its final block and bytes after the final block are
// content.inflate_failed (Go's reader does not look for trailing bytes, so this does). A valid
// stream that ends short is content.length_mismatch.
func Inflate(compressed []byte, contentLength int64) ([]byte, error) {
	src := bytes.NewReader(compressed) // a ByteReader, so flate reads no further than it needs
	zr := flate.NewReader(src)
	limit := contentLength + 1
	out, err := io.ReadAll(io.LimitReader(zr, limit))
	if int64(len(out)) >= limit {
		return nil, specenc.Errorf(CodeContentLengthMiss, "output exceeds content_length")
	}
	if err != nil {
		if errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, specenc.Errorf(CodeContentInflateFailed, "stream ends before its final block")
		}

		return nil, specenc.Errorf(CodeContentInflateFailed, "invalid DEFLATE data")
	}
	if src.Len() != 0 {
		return nil, specenc.Errorf(CodeContentInflateFailed, "bytes after the final block")
	}
	if int64(len(out)) != contentLength {
		return nil, specenc.Errorf(CodeContentLengthMiss, "inflated %d bytes, header says %d", len(out), contentLength)
	}

	return out, nil
}
