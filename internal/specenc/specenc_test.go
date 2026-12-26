package specenc

import (
	"errors"
	"strings"
	"testing"
)

func TestParseJSONRejections(t *testing.T) {
	for _, bad := range []string{"", "{", `{"a":1} x`, `{"a":1}{"b":2}`, "\xef\xbb\xbf{}", "{\"a\":\"\xff\"}", `{"a":}`, `[1,]`} {
		if _, err := ParseJSON([]byte(bad)); !errors.Is(err, ErrSyntax) {
			t.Errorf("%q: err = %v", bad, err)
		}
	}
	deep := strings.Repeat("[", 40) + strings.Repeat("]", 40)
	if _, err := ParseJSON([]byte(deep)); err == nil {
		t.Error("deep nesting accepted")
	}
}

func TestDuplicatesAreKeptAndLastWins(t *testing.T) {
	v, err := ParseJSON([]byte(`{"a":1,"b":{"c":1,"c":2},"a":3}`))
	if err != nil {
		t.Fatal(err)
	}
	if !v.HasDuplicates() {
		t.Error("duplicates not reported")
	}
	a, _ := v.Get("a")
	if n, _ := a.Int(); n != 3 {
		t.Errorf("last occurrence should win, got %d", n)
	}
	if !v.HasExactly("a", "b") || v.HasExactly("a") || v.HasExactly("a", "b", "z") {
		t.Error("HasExactly")
	}
	ok, _ := ParseJSON([]byte(`{"a":[{"x":1},{"x":2}]}`))
	if ok.HasDuplicates() {
		t.Error("same name in two objects is not a duplicate")
	}
}

func TestIntegerRule(t *testing.T) {
	good := map[string]int64{"0": 0, "7": 7, "-7": -7, "9007199254740991": MaxIntegerMagnitude, "-9007199254740991": -MaxIntegerMagnitude}
	for text, want := range good {
		v, _ := ParseJSON([]byte(text))
		if n, ok := v.Int(); !ok || n != want {
			t.Errorf("%s: %d %v", text, n, ok)
		}
	}
	for _, bad := range []string{"1.0", "1e3", "1E3", "-0", "9007199254740992", "-9007199254740992", "99999999999999999999", "01"} {
		v, err := ParseJSON([]byte(bad))
		if err != nil {
			continue // a syntax error is a rejection too
		}
		if _, ok := v.Int(); ok {
			t.Errorf("%s accepted as an integer", bad)
		}
	}
	if _, ok := (Value{Kind: String, Str: "1"}).Int(); ok {
		t.Error("a string is not an integer")
	}
}

func TestBase64urlIsCanonical(t *testing.T) {
	good := EncodeB64(make([]byte, 32))
	if _, ok := DecodeB64(good, 32); !ok {
		t.Fatal("canonical rejected")
	}
	last := []byte(EncodeB64([]byte{0xff, 0xff, 0xff, 0xff}))
	for _, bad := range []string{
		good + "=", good[:42], good + "A", strings.Replace(good, "A", "+", 1), strings.Replace(good, "A", "/", 1),
		good[:10] + "\n" + good[11:], string(last[:5]) + "B", // non-zero trailing bits
	} {
		n := 32
		if bad == string(last[:5])+"B" {
			n = 4
		}
		if _, ok := DecodeB64(bad, n); ok {
			t.Errorf("accepted %q", bad)
		}
	}
	if _, ok := DecodeB64("", 0); !ok {
		t.Error("empty is the canonical encoding of zero bytes")
	}
}

func TestUUIDOriginLabel(t *testing.T) {
	if !ValidUUID("0123abcd-0123-4abc-8def-0123456789ab") {
		t.Error("valid UUID rejected")
	}
	for _, bad := range []string{"0123ABCD-0123-4abc-8def-0123456789ab", "0123abcd01234abc8def0123456789ab", "0123abcd-0123-4abc-8def-0123456789a", "0123abcd-0123-4abc-8def-0123456789ag"} {
		if ValidUUID(bad) {
			t.Errorf("accepted %q", bad)
		}
	}
	b, ok := UUIDBytes("0123abcd-0123-4abc-8def-0123456789ab")
	if !ok || b[0] != 0x01 || b[15] != 0xab {
		t.Errorf("UUIDBytes %x", b)
	}
	for origin, local := range map[string]bool{
		"https://ln-web.example.ts.net": false, "http://localhost:8080": true, "http://127.0.0.1:9": true,
	} {
		if !ValidOrigin(origin, true) || ValidOrigin(origin, false) != !local {
			t.Errorf("origin %s", origin)
		}
	}
	for _, bad := range []string{
		"https://localhost", "https://Example.com", "https://example.com/", "https://example.com:443", "https://example.com.",
		"https://user@example.com", "http://example.com", "https://example.com/x", "https://-a.example.com", "https://a..com",
		"https://1.2.3.4", "https://100.101.102.103", "https://a.1b",
		"http://localhost:0", "http://localhost:08", "http://localhost:99999", "",
	} {
		if ValidOrigin(bad, true) {
			t.Errorf("accepted origin %q", bad)
		}
	}
	for _, label := range []string{"Safari on Mac", "a", strings.Repeat("x", 64)} {
		if !ValidLabel(label) {
			t.Errorf("label %q rejected", label)
		}
	}
	for _, label := range []string{"", " a", "a ", "tab\t", "café", strings.Repeat("x", 65)} {
		if ValidLabel(label) {
			t.Errorf("label %q accepted", label)
		}
	}
}

func TestPublicKeyChecks(t *testing.T) {
	if _, ok := ParseP256PublicKey(make([]byte, 65)); ok {
		t.Error("zero point accepted")
	}
	if _, ok := ParseP256PublicKey([]byte{2}); ok {
		t.Error("short key accepted")
	}
}

func TestFramingAndBuilder(t *testing.T) {
	if got := Frame([]byte("ab")); string(got) != "\x00\x00\x00\x02ab" {
		t.Errorf("Frame = %q", got)
	}
	got := new(ObjectBuilder).Str("a", `q"\/`).Int("b", -3).Raw("c", []byte("[1]")).Bytes()
	if string(got) != `{"a":"q\"\\/","b":-3,"c":[1]}` {
		t.Errorf("builder = %s", got)
	}
	if string(new(ObjectBuilder).Bytes()) != "{}" {
		t.Error("empty object")
	}
	err := Errorf("x.y", "detail")
	if CodeOf(err) != "x.y" || CodeOf(errors.New("z")) != "" {
		t.Error("CodeOf")
	}
	if !strings.Contains((&Error{Code: "c", Table: "t", Row: 3}).Error(), "t row 3") {
		t.Error("constraint message")
	}
}
