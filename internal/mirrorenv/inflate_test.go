package mirrorenv

import (
	"bytes"
	"compress/flate"
	"strings"
	"testing"
)

func deflateOf(t *testing.T, data []byte) []byte {
	t.Helper()
	out, err := Deflate(data)
	if err != nil {
		t.Fatal(err)
	}

	return out
}

func TestInflate(t *testing.T) {
	data := []byte(strings.Repeat("the quick brown fox ", 500))
	good := deflateOf(t, data)
	if out, err := Inflate(good, int64(len(data))); err != nil || !bytes.Equal(out, data) {
		t.Fatalf("round trip: %v", err)
	}
	// A stored (uncompressed) final block followed by junk, and a stream cut before its final block.
	var buf bytes.Buffer
	w, _ := flate.NewWriter(&buf, flate.NoCompression)
	_, _ = w.Write(data[:100])
	_ = w.Close()
	stored := buf.Bytes()
	bomb := deflateOf(t, make([]byte, 50<<20))
	cases := []struct {
		name       string
		compressed []byte
		length     int64
		want       string
	}{
		{"not deflate", []byte{0xff, 0xff, 0xff, 0xff, 0xff}, 100, CodeContentInflateFailed},
		{"empty input", nil, 100, CodeContentInflateFailed},
		{"trailing byte", append(append([]byte(nil), good...), 0), int64(len(data)), CodeContentInflateFailed},
		{"trailing junk after stored block", append(append([]byte(nil), stored...), 1, 2, 3), 100, CodeContentInflateFailed},
		{"cut before the final block", good[:len(good)-3], int64(len(data)), CodeContentInflateFailed},
		{"valid but short", good, int64(len(data)) + 1, CodeContentLengthMiss},
		{"valid but long by one", good, int64(len(data)) - 1, CodeContentLengthMiss},
		{"bomb", bomb, 1 << 20, CodeContentLengthMiss},
		{"too long, and corrupt afterwards", append(append([]byte(nil), good[:len(good)/2]...), 0xff, 0xff, 0xff, 0xff), 10, CodeContentLengthMiss},
	}
	for _, c := range cases {
		if _, err := Inflate(c.compressed, c.length); code(err) != c.want {
			t.Errorf("%s: code %q, want %q (%v)", c.name, code(err), c.want, err)
		}
	}
}
