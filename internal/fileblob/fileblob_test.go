package fileblob

import (
	"bytes"
	"crypto/sha256"
	"strings"
	"testing"
)

const (
	testItem         = "0f8fad5b-d9cb-469f-a165-70867728950e"
	testInstallation = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
)

func sealPDF(t *testing.T, plaintext []byte) *Sealed {
	t.Helper()
	s, err := Seal(plaintext, MediaPDF, testItem, testInstallation)
	if err != nil {
		t.Fatal(err)
	}

	return s
}

func TestSealOpensAndUsesAFreshKeyAndNonce(t *testing.T) {
	plaintext := []byte("%PDF-1.7\nhello\n")
	a, b := sealPDF(t, plaintext), sealPDF(t, plaintext)
	if bytes.Equal(a.Params.Key, b.Params.Key) || bytes.Equal(a.Params.Nonce, b.Params.Nonce) || bytes.Equal(a.Body, b.Body) {
		t.Error("two seals of the same file share a key, a nonce or a body")
	}
	if len(a.Body) != len(plaintext)+Overhead || !bytes.HasPrefix(a.Body, []byte(Magic)) || a.Params.Size != int64(len(plaintext)) {
		t.Errorf("body of %d bytes for a %d-byte file", len(a.Body), len(plaintext))
	}
	if sum := sha256.Sum256(a.Body); !bytes.Equal(sum[:], a.Params.BodySHA256) {
		t.Error("body_sha256 is not over the whole body")
	}
	got, err := Open(a.Body, true, a.Params, testItem, testInstallation)
	if err != nil || !bytes.Equal(got, plaintext) {
		t.Fatalf("Open = %q, %v", got, err)
	}
}

func TestSealRefusesWhatNoProposalCanCarry(t *testing.T) {
	for name, c := range map[string]struct {
		plaintext []byte
		mediaType string
	}{
		"empty":         {nil, MediaPDF},
		"over 16 MiB":   {make([]byte, MaxSize+1), MediaCSV},
		"another type":  {[]byte("x"), "text/plain"},
		"no media type": {[]byte("x"), ""},
	} {
		if _, err := Seal(c.plaintext, c.mediaType, testItem, testInstallation); err == nil {
			t.Errorf("%s: sealed", name)
		}
	}
	if _, err := Seal([]byte("x"), MediaCSV, strings.ToUpper(testItem), testInstallation); err == nil {
		t.Error("an upper-case item ID was accepted")
	}
	if _, err := SealFixed([]byte("x"), make([]byte, 31), make([]byte, NonceSize), MediaCSV, testItem, testInstallation); err == nil {
		t.Error("a 31-byte key was accepted")
	}
}

func TestTheLargestFileOpensAndOneByteMoreIsFraming(t *testing.T) {
	plaintext := make([]byte, MaxSize)
	copy(plaintext, "%PDF-")
	s := sealPDF(t, plaintext)
	if len(s.Body) != MaxBodySize {
		t.Fatalf("body of %d bytes, want %d", len(s.Body), MaxBodySize)
	}
	if _, err := Open(s.Body, true, s.Params, testItem, testInstallation); err != nil {
		t.Fatalf("the largest file: %v", err)
	}
	// One byte over the cap fails framing before the hash is computed.
	longer := append(bytes.Clone(s.Body), 0)
	if _, err := Open(longer, true, withHash(s.Params, longer), testItem, testInstallation); StepOf(err) != StepFraming {
		t.Errorf("a body over the cap: %v", err)
	}
}

func withHash(p Params, body []byte) Params {
	sum := sha256.Sum256(body)
	p.BodySHA256 = sum[:]

	return p
}

func TestEveryCheckIsReachableInOrder(t *testing.T) {
	s := sealPDF(t, []byte("%PDF-1.7\n"))
	other := sealPDF(t, []byte("%PDF-1.7\n"))
	notPDF, err := Seal([]byte("PDF-1.7\n"), MediaPDF, testItem, testInstallation)
	if err != nil {
		t.Fatal(err)
	}
	bigger := s.Params
	bigger.Size++
	for name, c := range map[string]struct {
		body  []byte
		found bool
		p     Params
		step  int
	}{
		"missing":    {nil, false, s.Params, StepPresent},
		"framing":    {s.Body[:MinBodySize-1], true, s.Params, StepFraming},
		"hash":       {other.Body, true, s.Params, StepHash},
		"open":       {other.Body, true, withHash(s.Params, other.Body), StepOpen},
		"length":     {s.Body, true, bigger, StepLength},
		"content":    {notPDF.Body, true, notPDF.Params, StepContent},
		"no failure": {s.Body, true, s.Params, 0},
	} {
		_, err := Open(c.body, c.found, c.p, testItem, testInstallation)
		if got := StepOf(err); got != c.step {
			t.Errorf("%s: check %d (%v), want %d", name, got, err, c.step)
		}
		want := ReasonInvalid
		if c.step == StepPresent {
			want = ReasonMissing
		}
		if c.step != 0 && ReasonOf(err) != want {
			t.Errorf("%s: reason %q, want %q", name, ReasonOf(err), want)
		}
	}
}

func TestOpenRefusesParamsNoProposalHas(t *testing.T) {
	s := sealPDF(t, []byte("%PDF-"))
	bad := s.Params
	bad.MediaType = "text/plain"
	if _, err := Open(s.Body, true, bad, testItem, testInstallation); err == nil || StepOf(err) != 0 {
		t.Errorf("a bad media type: %v, want an error that is not a check", err)
	}
	if _, err := Open(s.Body, false, s.Params, "not-a-uuid", testInstallation); err == nil || StepOf(err) != 0 {
		t.Errorf("a bad item ID: %v, want an error that is not a check", err)
	}
}

func TestAADLayout(t *testing.T) {
	aad, err := AAD(testItem, testInstallation)
	if err != nil {
		t.Fatal(err)
	}
	if len(aad) != len(DomainAAD)+36+16 || !bytes.HasPrefix(aad, []byte(DomainAAD+testItem)) {
		t.Errorf("AAD %x", aad)
	}
	if !bytes.Equal(aad[len(aad)-16:], []byte{0xaa, 0xaa, 0xaa, 0xaa, 0xbb, 0xbb, 0x4c, 0xcc, 0x8d, 0xdd, 0xee, 0xee, 0xee, 0xee, 0xee, 0xee}) {
		t.Errorf("installation bytes %x", aad[len(aad)-16:])
	}
}

func TestCSVTextReadsUTF8ElseLatin1(t *testing.T) {
	for _, c := range []struct {
		in      []byte
		text    string
		reading string
	}{
		{[]byte("a,b\n"), "a,b\n", ReadingUTF8},
		{[]byte("\xEF\xBB\xBFCaf\xC3\xA9"), "\uFEFFCaf\u00E9", ReadingUTF8},
		{[]byte("Caf\xE9"), "Caf\u00E9", ReadingLatin1},
		{[]byte("\x80\x9F\xFF"), "\u0080\u009F\u00FF", ReadingLatin1},
		{[]byte("\xED\xA0\x80"), "\u00ED\u00A0\u0080", ReadingLatin1}, // an encoded surrogate is not UTF-8
		{[]byte("\xC0\xAF"), "\u00C0\u00AF", ReadingLatin1},           // an overlong form is not UTF-8
	} {
		text, reading := CSVText(c.in)
		if text != c.text || reading != c.reading {
			t.Errorf("CSVText(%x) = %q, %s; want %q, %s", c.in, text, reading, c.text, c.reading)
		}
	}
}
