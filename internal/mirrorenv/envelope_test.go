package mirrorenv

import (
	"bytes"
	"encoding/binary"
	"os/exec"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

func TestRoundTripForBothRecipients(t *testing.T) {
	r := newRig(t)
	content := mirrorJSON(t, 1)
	env := r.seal(t, content, 3, 1)
	for name, self := range map[string]Self{"A": r.selfA, "B": r.selfB} {
		out, err := Open(env, r.pins, self, State{})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if !bytes.Equal(out.Content, content) || out.NoOp {
			t.Errorf("%s: content differs", name)
		}
		h := out.Header
		if h.Version != 3 || h.SchemaMinor != 1 || h.ContentLength != int64(len(content)) || len(h.Recipients) != 2 || h.V != 1 {
			t.Errorf("%s: header %+v", name, h)
		}
	}
	// The server's view: steps 1 to 5 only.
	h, err := VerifyForStore(env, r.pins)
	if err != nil || h.Version != 3 {
		t.Errorf("VerifyForStore: %v", err)
	}
}

func TestSealRefusesBadInput(t *testing.T) {
	r := newRig(t)
	content := mirrorJSON(t, 0)
	good := r.input(content, 1, 0)
	mutations := map[string]func(*SealInput){
		"no recipients":    func(in *SealInput) { in.Recipients = nil },
		"17 recipients":    func(in *SealInput) { in.Recipients = append(in.Recipients, make([]BrowserKey, 15)...) },
		"duplicate device": func(in *SealInput) { in.Recipients = []BrowserKey{r.recipient[0], r.recipient[0]} },
		"bad key":          func(in *SealInput) { in.Recipients = []BrowserKey{{deviceA, make([]byte, 65)}} },
		"version 0":        func(in *SealInput) { in.Version = 0 },
		"minor 1001":       func(in *SealInput) { in.Minor = 1001 },
		"bad installation": func(in *SealInput) { in.InstallationID = "X" },
		"content 1 byte":   func(in *SealInput) { in.Content = []byte("x") },
	}
	for name, mutate := range mutations {
		in := good
		in.Recipients = append([]BrowserKey(nil), good.Recipients...)
		mutate(&in)
		if _, err := Seal(in, r.phone); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestStep1EnvelopeMalformed(t *testing.T) {
	r := newRig(t)
	env := r.seal(t, mirrorJSON(t, 0), 1, 0)
	p, _ := split(env)
	hEnd := 8 + 4 + len(p.header)
	// Truncation at every boundary and a few places between.
	for _, n := range []int{0, 7, 8, 11, 12, 12 + len(p.header) - 1, hEnd, hEnd + 3, hEnd + 4, hEnd + 4 + 16, len(env) - 65, len(env) - 1} {
		if _, err := VerifyForStore(env[:n], r.pins); code(err) != CodeEnvelopeMalformed {
			t.Errorf("truncated to %d: %q", n, code(err))
		}
	}
	with := func(edit func([]byte) []byte) []byte { return edit(append([]byte(nil), env...)) }
	cases := map[string][]byte{
		"wrong magic": with(func(b []byte) []byte { b[0] = 'X'; return b }),
		"H = 0":       with(func(b []byte) []byte { binary.BigEndian.PutUint32(b[8:], 0); return b }),
		"H too large": with(func(b []byte) []byte { binary.BigEndian.PutUint32(b[8:], MaxHeader+1); return b }),
		"H huge":      with(func(b []byte) []byte { binary.BigEndian.PutUint32(b[8:], 0xffffffff); return b }),
		"C small":     with(func(b []byte) []byte { binary.BigEndian.PutUint32(b[hEnd:], 16); return b }),
		"C huge":      with(func(b []byte) []byte { binary.BigEndian.PutUint32(b[hEnd:], 0xffffffff); return b }),
		"C too long": with(func(b []byte) []byte {
			binary.BigEndian.PutUint32(b[hEnd:], uint32(len(p.ciphertext)+1)) //nolint:gosec // test sizes
			return b
		}),
		"trailing": with(func(b []byte) []byte { return append(b, 0) }),
	}
	for name, b := range cases {
		if _, err := VerifyForStore(b, r.pins); code(err) != CodeEnvelopeMalformed {
			t.Errorf("%s: %q", name, code(err))
		}
	}
}

func headerOf(t *testing.T, env []byte) string {
	t.Helper()
	p, err := split(env)
	if err != nil {
		t.Fatal(err)
	}

	return string(p.header)
}

func TestSteps2And3Header(t *testing.T) {
	r := newRig(t)
	env := r.seal(t, mirrorJSON(t, 0), 1, 0)
	h := headerOf(t, env)
	rec := h[strings.Index(h, `"recipients":[`)+len(`"recipients":[`) : strings.Index(h, `],"v":1`)]
	first := rec[:strings.Index(rec, "},{")+1]
	second := rec[len(first)+1:]
	nonce := h[strings.Index(h, `"nonce":"`)+9:]
	nonce = nonce[:strings.Index(nonce, `"`)]
	swap := func(old, new string) string {
		if !strings.Contains(h, old) {
			t.Fatalf("%q not in header", old)
		}

		return strings.Replace(h, old, new, 1)
	}
	cases := []struct {
		name   string
		header string
		want   string
	}{
		{"not json", "nope", CodeHeaderMalformed},
		{"array", "[]", CodeHeaderMalformed},
		{"non-ASCII byte", swap(`"ln-web-mirror"`, "\"ln-web-mirr\xc3\xb6r\""), CodeHeaderMalformed},
		{"unknown member", swap(`"v":1,`, `"v":1,"x":1,`), CodeHeaderMalformed},
		{"missing member", swap(`"v":1,`, ``), CodeHeaderMalformed},
		{"string for integer", swap(`"version":1`, `"version":"1"`), CodeHeaderMalformed},
		{"version 0", swap(`"version":1`, `"version":0`), CodeHeaderMalformed},
		{"float", swap(`"version":1`, `"version":1.0`), CodeHeaderMalformed},
		{"exponent", swap(`"version":1`, `"version":1e0`), CodeHeaderMalformed},
		{"unsafe integer", swap(`"version":1`, `"version":9007199254740993`), CodeHeaderMalformed},
		{"minor 1001", swap(`"mirror_schema_minor":0`, `"mirror_schema_minor":1001`), CodeHeaderMalformed},
		{"content_length 1", swap(`"content_length":`, `"content_length":1,"x":`), CodeHeaderMalformed},
		{"short nonce", swap(nonce, nonce[:15]), CodeHeaderMalformed},
		{"padded nonce", swap(nonce, nonce+"="), CodeHeaderMalformed},
		{"bad installation", swap(installation, strings.ToUpper(installation)), CodeHeaderMalformed},
		{"bad protocol format", swap(`"ln-web-mirror"`, `"LN WEB"`), CodeHeaderMalformed},
		{"no recipients", strings.Replace(h, rec, "", 1), CodeHeaderMalformed},
		{"duplicate recipient", strings.Replace(h, rec, first+","+first, 1), CodeHeaderMalformed},
		{"17 recipients", strings.Replace(h, rec, strings.Repeat(first+",", 16)+first, 1), CodeHeaderMalformed},
		{"unsorted recipients", strings.Replace(h, rec, second+","+first, 1), CodeHeaderNotCanonical},
		{"whitespace", strings.Replace(h, `{"content_length"`, `{ "content_length"`, 1), CodeHeaderNotCanonical},
		{"escaped character", swap(`"ln-web-mirror"`, `"ln\u002dweb-mirror"`), CodeHeaderNotCanonical},
		{"reordered members", `{"version":1,` + strings.TrimSuffix(h, `,"version":1}`)[1:] + `}`, CodeHeaderNotCanonical},
		{"duplicate member", strings.TrimSuffix(h, "}") + `,"version":1}`, CodeHeaderNotCanonical},
		// A duplicate waits for the format checks: the last occurrence is malformed here.
		{"duplicate with a format error", strings.TrimSuffix(h, "}") + `,"version":0}`, CodeHeaderMalformed},
		{"v 2", swap(`"v":1`, `"v":2`), CodeHeaderUnsupported},
		{"major 2", swap(`"mirror_schema_major":1`, `"mirror_schema_major":2`), CodeHeaderUnsupported},
		{"protocol", swap(`"ln-web-mirror"`, `"ln-web-other"`), CodeHeaderUnsupported},
	}
	for _, c := range cases {
		b := r.withHeader(t, env, []byte(c.header))
		if _, err := VerifyForStore(b, r.pins); code(err) != c.want {
			t.Errorf("%s: code %q, want %q", c.name, code(err), c.want)
		}
	}
}

func TestSteps4And5(t *testing.T) {
	r := newRig(t)
	env := r.seal(t, mirrorJSON(t, 0), 1, 0)
	other := Pins{InstallationID: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef", PhoneSigningPublicKey: r.phonePub}
	if _, err := VerifyForStore(env, other); code(err) != CodeWrongInstallation {
		t.Errorf("installation: %q", code(err))
	}
	otherKey := newRig(t)
	if _, err := VerifyForStore(env, Pins{InstallationID: installation, PhoneSigningPublicKey: otherKey.phonePub}); code(err) != CodeWrongPhoneKey {
		t.Errorf("phone key: %q", code(err))
	}
	if _, err := VerifyForStore(env, Pins{InstallationID: installation, PhoneSigningPublicKey: []byte{1}}); code(err) != CodeWrongPhoneKey {
		t.Errorf("garbage pin: %q", code(err))
	}
	p, _ := split(env)
	hEnd := 8 + 4 + len(p.header)
	flips := map[string]int{
		"header byte (version digit)": strings.Index(string(env), `"version":1`) + len(`"version":`),
		"ciphertext byte":             hEnd + 4 + 5,
		"signature byte":              len(env) - 3,
		"length prefix":               11, // H grows by 256: caught as malformed instead, see below
	}
	delete(flips, "length prefix")
	for name, i := range flips {
		b := append([]byte(nil), env...)
		b[i] ^= 0x01
		if name == "header byte (version digit)" {
			b[i] = '2' // still a valid canonical header
		}
		if _, err := VerifyForStore(b, r.pins); code(err) != CodeSignatureInvalid {
			t.Errorf("%s: %q", name, code(err))
		}
	}
	// Signed by someone else.
	if _, err := VerifyForStore(otherKey.resign(t, p.header, p.ciphertext), r.pins); code(err) != CodeSignatureInvalid {
		t.Errorf("foreign signature: %q", code(err))
	}
}

func TestStep6Versions(t *testing.T) {
	r := newRig(t)
	content := mirrorJSON(t, 0)
	env5 := r.seal(t, content, 5, 0)
	open := func(env []byte, st State) (*Opened, error) { return Open(env, r.pins, r.selfA, st) }
	if o, err := open(env5, State{HighestVersion: 6}); code(err) != CodeVersionRollback || o == nil || o.Header.Version != 5 {
		t.Errorf("rollback: %v", err)
	}
	other := r.seal(t, content, 5, 0)
	if bytes.Equal(other, env5) {
		t.Fatal("two seals should differ (random key and nonce)")
	}
	if _, err := open(other, State{HighestVersion: 5, Cached: env5}); code(err) != CodeVersionReplay {
		t.Errorf("replay: %q", code(err))
	}
	o, err := open(env5, State{HighestVersion: 5, Cached: env5})
	if err != nil || !o.NoOp || o.Content != nil {
		t.Errorf("same bytes must be a no-op: %v", err)
	}
	// The same version without a cached envelope is opened normally.
	if o, err := open(env5, State{HighestVersion: 5}); err != nil || o.NoOp {
		t.Errorf("no cache: %v", err)
	}
	if _, err := open(env5, State{HighestVersion: 4, Cached: other}); err != nil {
		t.Errorf("newer version: %v", err)
	}
}

func TestSteps7And8Recipients(t *testing.T) {
	r := newRig(t)
	env := r.seal(t, mirrorJSON(t, 0), 1, 0)
	stranger := newRig(t)
	open := func(self Self) error { _, err := Open(env, r.pins, self, State{}); return err }
	if code(open(Self{DeviceID: "11111111-2222-4333-8444-555555555557", RecipientKey: stranger.a})) != CodeRecipientMissing {
		t.Error("stranger")
	}
	// Key ID matches, device ID does not; device ID matches, key does not.
	if code(open(Self{DeviceID: deviceB, RecipientKey: r.a})) != CodeRecipientMissing {
		t.Error("key of A with the device ID of B")
	}
	if code(open(Self{DeviceID: deviceA, RecipientKey: stranger.a})) != CodeRecipientMissing {
		t.Error("device ID of A with another key")
	}
	// A wrap sealed with the wrong version in its AAD, validly signed.
	inst, _ := specenc.UUIDBytes(installation)
	wrongAAD := func(contentKey, _ []byte, bk BrowserKey) ([]byte, []byte, error) {
		id := specenc.KeyID(bk.PublicKey)
		return HPKEWrap(contentKey, KeyAAD(inst, 99, id[:]), bk)
	}
	var key [32]byte
	var nonce [12]byte
	bad, err := SealWith(r.input(mirrorJSON(t, 0), 1, 0), key, nonce, wrongAAD, r.phone) //nolint:gosec // a fixed nonce is fine in a test
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Open(bad, r.pins, r.selfA, State{}); code(err) != CodeRecipientOpenFailed {
		t.Errorf("wrong AAD: %q", code(err))
	}
}

func TestSteps9To10Content(t *testing.T) {
	r := newRig(t)
	good := mirrorJSON(t, 1)
	open := func(env []byte) (*Opened, error) { return Open(env, r.pins, r.selfA, State{}) }

	env := r.craft(t, deflateOf(t, good), int64(len(good)), nil)
	if _, err := open(env); err != nil {
		t.Fatalf("crafted baseline: %v", err)
	}
	// Step 9: a corrupted content tag, validly signed.
	p, _ := split(env)
	tag := append([]byte(nil), p.ciphertext...)
	tag[len(tag)-1] ^= 1
	if _, err := open(r.resign(t, p.header, tag)); code(err) != CodeContentOpenFailed {
		t.Errorf("tag: %q", code(err))
	}
	// Step 9 again: the AAD binds the header, so a re-signed edit of a harmless header field fails.
	edited := strings.Replace(string(p.header), `"created_at_ms":1,`, `"created_at_ms":2,`, 1)
	if _, err := open(r.withHeader(t, env, []byte(edited))); code(err) != CodeContentOpenFailed {
		t.Errorf("header edit: %q", code(err))
	}
	// Step 10.
	z := deflateOf(t, good)
	steps10 := map[string]struct {
		compressed []byte
		length     int64
		want       string
	}{
		"invalid deflate":     {[]byte{0xff, 0xff, 0xff}, int64(len(good)), CodeContentInflateFailed},
		"trailing bytes":      {append(append([]byte(nil), z...), 0), int64(len(good)), CodeContentInflateFailed},
		"cut stream":          {z[:len(z)-2], int64(len(good)), CodeContentInflateFailed},
		"one byte short":      {z, int64(len(good)) + 1, CodeContentLengthMiss},
		"past content_length": {z, int64(len(good)) - 1, CodeContentLengthMiss},
		"bomb":                {deflateOf(t, make([]byte, 50<<20)), 1 << 20, CodeContentLengthMiss},
	}
	for name, c := range steps10 {
		if _, err := open(r.craft(t, c.compressed, c.length, nil)); code(err) != c.want {
			t.Errorf("%s: %q, want %q", name, code(err), c.want)
		}
	}
}

func TestEncodeHeaderIsCanonicalAndRoundTrips(t *testing.T) {
	r := newRig(t)
	env := r.seal(t, mirrorJSON(t, 0), 7, 0)
	p, _ := split(env)
	h, err := ParseHeader(p.header)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(EncodeHeader(*h), p.header) {
		t.Error("re-encoding differs")
	}
	order := []string{"content_length", "created_at_ms", "installation_id", "mirror_schema_major", "mirror_schema_minor", "nonce",
		"phone_signing_key_id", "protocol", "recipients", "v", "version"}
	last := -1
	for _, name := range order {
		i := strings.Index(string(p.header), `"`+name+`":`)
		if i <= last {
			t.Errorf("%s out of order", name)
		}
		last = i
	}
}

// D1: the server links this package for VerifyForStore, so it must not carry the content parser, its
// SQLite loader or the embedded spec documents.
func TestDependenciesExcludeTheContentParser(t *testing.T) {
	goTool, err := exec.LookPath("go")
	if err != nil {
		t.Skip("go is not on PATH")
	}
	out, err := exec.CommandContext(t.Context(), goTool, "list", "-deps", ".").CombinedOutput() //nolint:gosec // the go tool found on PATH
	if err != nil {
		t.Fatalf("go list: %v\n%s", err, out)
	}
	for _, dep := range strings.Fields(string(out)) {
		for _, banned := range []string{"internal/mirrorschema", "modernc.org/sqlite", "ln-web/spec", "database/sql"} {
			if strings.HasSuffix(dep, banned) || strings.Contains(dep, banned+"/") {
				t.Errorf("mirrorenv depends on %s", dep)
			}
		}
	}
}
