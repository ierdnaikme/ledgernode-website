package inboxenv

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/binary"
	"os/exec"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

const (
	installationID = "11111111-2222-4333-8444-555555555555"
	deviceA        = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	deviceB        = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	itemID         = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
	proposal       = `{"kind":"transaction.create","transaction":{},"v":1}`
)

type world struct {
	inbox   *ecdh.PrivateKey
	signerA *ecdsa.PrivateKey
	signerB *ecdsa.PrivateKey
	pins    Pins
	paired  BrowserLookup
}

func newWorld(t *testing.T) *world {
	t.Helper()
	inbox, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	a, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	b, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	keyA, _ := a.PublicKey.Bytes()
	keyB, _ := b.PublicKey.Bytes()
	browsers := map[string]Browser{
		deviceA: {DeviceID: deviceA, SigningPublicKey: keyA},
		deviceB: {DeviceID: deviceB, SigningPublicKey: keyB},
	}

	return &world{
		inbox: inbox, signerA: a, signerB: b,
		pins:   Pins{InstallationID: installationID, PhoneInboxPublicKey: inbox.PublicKey().Bytes()},
		paired: func(id string) (Browser, bool) { br, ok := browsers[id]; return br, ok },
	}
}

func (w *world) input() SealInput {
	return SealInput{
		InstallationID: installationID, ItemID: itemID, BrowserDeviceID: deviceA, CreatedAtMs: 1762700000000,
		PhoneInboxPublicKey: w.pins.PhoneInboxPublicKey, Proposal: []byte(proposal),
	}
}

func (w *world) seal(t *testing.T) []byte {
	t.Helper()
	item, err := Seal(w.input(), w.signerA)
	if err != nil {
		t.Fatal(err)
	}

	return item
}

// parts splits a valid item for a test that edits one piece.
func mustSplit(t *testing.T, item []byte) parts {
	t.Helper()
	p, err := split(item)
	if err != nil {
		t.Fatal(err)
	}

	return p
}

// resign builds an item from the given pieces and signs it with signer, so that a test can reach a
// step after 1 to 4 with exactly one defect.
func resign(t *testing.T, header, ciphertext []byte, signer *ecdsa.PrivateKey) []byte {
	t.Helper()
	unsigned := Assemble(header, ciphertext, make([]byte, signatureLength))
	sig, err := mirrorenv.SignRaw(signer, SignedBytes(unsigned))
	if err != nil {
		t.Fatal(err)
	}

	return Assemble(header, ciphertext, sig)
}

func wantCode(t *testing.T, err error, code string) {
	t.Helper()
	if got := specenc.CodeOf(err); got != code {
		t.Fatalf("code = %q (%v), want %q", got, err, code)
	}
}

func TestRoundTrip(t *testing.T) {
	w := newWorld(t)
	item := w.seal(t)
	if len(item) > MaxItem {
		t.Fatalf("item is %d bytes, the maximum is %d", len(item), MaxItem)
	}
	h, err := VerifyForStore(item, w.pins, SingleBrowser(Browser{DeviceID: deviceA, SigningPublicKey: mustKey(t, w.signerA)}))
	if err != nil || h.ItemID != itemID || h.BrowserDeviceID != deviceA || h.V != 1 || h.Protocol != Protocol {
		t.Fatalf("VerifyForStore = %+v, %v", h, err)
	}
	opened, err := Open(item, w.pins, w.paired, w.inbox)
	if err != nil || string(opened.Proposal) != proposal || opened.Header.ItemID != itemID {
		t.Fatalf("Open = %+v, %v", opened, err)
	}
	// Header is built by hand, so it equals its own canonical re-encoding.
	if !bytes.Equal(EncodeHeader(*opened.Header), mustSplit(t, item).header) {
		t.Error("header is not canonical")
	}
}

func mustKey(t *testing.T, k *ecdsa.PrivateKey) []byte {
	t.Helper()
	b, err := k.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}

	return b
}

func TestMaximumItemSize(t *testing.T) {
	w := newWorld(t)
	in := w.input()
	in.Proposal = bytes.Repeat([]byte{' '}, MaxProposal)
	item, err := Seal(in, w.signerA)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Open(item, w.pins, w.paired, w.inbox); err != nil {
		t.Fatal(err)
	}
	in.Proposal = bytes.Repeat([]byte{' '}, MaxProposal+1)
	if _, err := Seal(in, w.signerA); err == nil {
		t.Error("an oversized proposal was sealed")
	}
	in.Proposal = []byte("x")
	if _, err := Seal(in, w.signerA); err == nil {
		t.Error("a one-byte proposal was sealed")
	}
}

// Step 1.
func TestItemMalformed(t *testing.T) {
	w := newWorld(t)
	item := w.seal(t)
	p := mustSplit(t, item)
	hOff := len(Magic)
	cOff := len(Magic) + 4 + len(p.header)
	ciphertextLen := binary.BigEndian.Uint32(item[cOff:])
	with := func(edit func([]byte) []byte) []byte { return edit(bytes.Clone(item)) }
	setLen := func(off int, n uint32) func([]byte) []byte {
		return func(b []byte) []byte { binary.BigEndian.PutUint32(b[off:], n); return b }
	}
	tests := map[string][]byte{
		"empty":                   nil,
		"too short":               item[:50],
		"truncated by one":        item[:len(item)-1],
		"truncated in header":     item[:hOff+4+len(p.header)/2],
		"truncated at ciphertext": item[:cOff+4+len(p.ciphertext)],
		"trailing byte":           append(bytes.Clone(item), 0),
		"wrong magic":             with(func(b []byte) []byte { b[0] = 'X'; return b }),
		"H is 0":                  with(setLen(hOff, 0)),
		"H is 2049":               with(setLen(hOff, MaxHeader+1)),
		"H is huge":               with(setLen(hOff, 0xFFFFFFFF)),
		"C is 17":                 with(setLen(cOff, 17)),
		"C is 8209":               with(setLen(cOff, MaxCiphertext+1)),
		"C is huge":               with(setLen(cOff, 0xFFFFFFFF)),
		"C too small for length":  with(setLen(cOff, ciphertextLen-1)),
		"C too large for length":  with(setLen(cOff, ciphertextLen+1)),
	}
	for name, bad := range tests {
		t.Run(name, func(t *testing.T) {
			_, err := VerifyForStore(bad, w.pins, w.paired)
			wantCode(t, err, CodeItemMalformed)
			_, err = Open(bad, w.pins, w.paired, w.inbox)
			wantCode(t, err, CodeItemMalformed)
		})
	}
}

func header(t *testing.T, w *world, edit func(*Header)) []byte {
	t.Helper()
	p := mustSplit(t, w.seal(t))
	h, err := ParseHeader(p.header)
	if err != nil {
		t.Fatal(err)
	}
	edit(h)

	return EncodeHeader(*h)
}

// Steps 2 to 5, each with one defect. The item is re-signed, so only the named step can fail.
func TestHeaderAndPinChecks(t *testing.T) {
	w := newWorld(t)
	good := mustSplit(t, w.seal(t))
	otherKey := specenc.KeyID([]byte("not a key"))
	object := string(good.header)
	tests := []struct {
		name   string
		header []byte
		signer *ecdsa.PrivateKey
		code   string
	}{
		{"not JSON", []byte("{"), w.signerA, CodeHeaderMalformed},
		{"not an object", []byte("[]"), w.signerA, CodeHeaderMalformed},
		{"not ASCII", []byte(strings.Replace(object, "ln-web-inbox", "ln-web-inbo\xc3\xa9", 1)), w.signerA, CodeHeaderMalformed},
		{"missing member", []byte(strings.Replace(object, `"v":1`, `"w":1`, 1)), w.signerA, CodeHeaderMalformed},
		{"extra member", []byte(strings.Replace(object, `{`, `{"a":1,`, 1)), w.signerA, CodeHeaderMalformed},
		{"item_id upper case", []byte(strings.Replace(object, itemID, strings.ToUpper(itemID), 1)), w.signerA, CodeHeaderMalformed},
		{"short key ID", header(t, w, func(h *Header) { h.PhoneInboxKeyID = h.PhoneInboxKeyID[:31] }), w.signerA, CodeHeaderMalformed},
		{"v is a string", []byte(strings.Replace(object, `"v":1`, `"v":"1"`, 1)), w.signerA, CodeHeaderMalformed},
		{"v is 0", []byte(strings.Replace(object, `"v":1`, `"v":0`, 1)), w.signerA, CodeHeaderMalformed},
		{"protocol upper case", []byte(strings.Replace(object, "ln-web-inbox", "LN-WEB-INBOX", 1)), w.signerA, CodeHeaderMalformed},
		{"negative time", []byte(strings.Replace(object, `"created_at_ms":1762700000000`, `"created_at_ms":-1`, 1)), w.signerA, CodeHeaderMalformed},
		{"whitespace", []byte(strings.Replace(object, `,"created_at_ms"`, `, "created_at_ms"`, 1)), w.signerA, CodeHeaderNotCanonical},
		{"reordered", []byte(`{"v":1,` + strings.TrimSuffix(strings.TrimPrefix(strings.Replace(object, `,"v":1`, ``, 1), `{`), `}`) + `}`), w.signerA, CodeHeaderNotCanonical},
		{"duplicate member", []byte(strings.Replace(object, `"v":1`, `"v":1,"v":1`, 1)), w.signerA, CodeHeaderNotCanonical},
		{"escape", []byte(strings.Replace(object, "ln-web-inbox", "ln\\u002dweb-inbox", 1)), w.signerA, CodeHeaderNotCanonical},
		{"lone surrogate escape", []byte(strings.Replace(object, "ln-web-inbox", "ln-web-inbo"+"\\ud800", 1)), w.signerA, CodeHeaderMalformed},
		{"v is 2", header(t, w, func(h *Header) { h.V = 2 }), w.signerA, CodeHeaderUnsupported},
		{"another protocol", header(t, w, func(h *Header) { h.Protocol = "ln-web-mirror" }), w.signerA, CodeHeaderUnsupported},
		{"wrong installation", header(t, w, func(h *Header) { h.InstallationID = deviceA }), w.signerA, CodeWrongInstallation},
		{"wrong phone key", header(t, w, func(h *Header) { h.PhoneInboxKeyID = otherKey[:] }), w.signerA, CodeWrongPhoneKey},
		{"unpaired browser", header(t, w, func(h *Header) { h.BrowserDeviceID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }), w.signerA, CodeUnknownBrowser},
		{"wrong signing key ID", header(t, w, func(h *Header) { h.BrowserSigningKeyID = otherKey[:] }), w.signerA, CodeUnknownBrowser},
		{"signed by another browser", good.header, w.signerB, CodeSignatureInvalid},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			item := resign(t, test.header, good.ciphertext, test.signer)
			_, err := Open(item, w.pins, w.paired, w.inbox)
			wantCode(t, err, test.code)
			_, err = VerifyForStore(item, w.pins, w.paired)
			wantCode(t, err, test.code)
		})
	}
}

func TestSignatureInvalid(t *testing.T) {
	w := newWorld(t)
	item := w.seal(t)
	p := mustSplit(t, item)
	for name, edit := range map[string]func([]byte){
		"changed header byte":     func(b []byte) { b[len(Magic)+4+10] ^= 1 },
		"changed ciphertext byte": func(b []byte) { b[len(Magic)+4+len(p.header)+4+3] ^= 1 },
		"changed signature byte":  func(b []byte) { b[len(b)-1] ^= 1 },
		"zero signature":          func(b []byte) { clear(b[len(b)-signatureLength:]) },
	} {
		t.Run(name, func(t *testing.T) {
			bad := bytes.Clone(item)
			edit(bad)
			_, err := VerifyForStore(bad, w.pins, w.paired)
			// A changed header byte may also break the header; the first failure wins.
			if name == "changed header byte" {
				if specenc.CodeOf(err) == "" {
					t.Fatal("accepted")
				}

				return
			}
			wantCode(t, err, CodeSignatureInvalid)
		})
	}
}

// Step 4 for the server: the browser must be the authenticated device with its registered key.
func TestServerPinsTheAuthenticatedBrowser(t *testing.T) {
	w := newWorld(t)
	item := w.seal(t) // sent by browser A
	b := SingleBrowser(Browser{DeviceID: deviceB, SigningPublicKey: mustKey(t, w.signerB)})
	_, err := VerifyForStore(item, w.pins, b)
	wantCode(t, err, CodeUnknownBrowser)
	// Right device ID, but the key it registered is another one.
	wrongKey := SingleBrowser(Browser{DeviceID: deviceA, SigningPublicKey: mustKey(t, w.signerB)})
	_, err = VerifyForStore(item, w.pins, wrongKey)
	wantCode(t, err, CodeUnknownBrowser)
	// Browser B posts a valid item of its own.
	in := w.input()
	in.BrowserDeviceID = deviceB
	own, err := Seal(in, w.signerB)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyForStore(own, w.pins, b); err != nil {
		t.Fatal(err)
	}
}

// Step 6.
func TestContentOpenFailed(t *testing.T) {
	w := newWorld(t)
	good := mustSplit(t, w.seal(t))
	wrongKey, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Run("another inbox key", func(t *testing.T) {
		opened, err := Open(w.seal(t), w.pins, w.paired, wrongKey)
		wantCode(t, err, CodeContentOpenFailed)
		if opened == nil || opened.Header == nil || opened.Header.ItemID != itemID || opened.Proposal != nil {
			t.Errorf("a step 6 failure must return the header of the authentic item: %+v", opened)
		}
	})
	t.Run("validly signed with another AAD", func(t *testing.T) {
		enc, seal, err := HPKEEncap(w.pins.PhoneInboxPublicKey, []byte(DomainInfo))
		if err != nil {
			t.Fatal(err)
		}
		h, _ := ParseHeader(good.header)
		h.Enc = enc
		hdr := EncodeHeader(*h)
		ciphertext, err := seal([]byte("another aad"), []byte(proposal))
		if err != nil {
			t.Fatal(err)
		}
		_, err = Open(resign(t, hdr, ciphertext, w.signerA), w.pins, w.paired, w.inbox)
		wantCode(t, err, CodeContentOpenFailed)
	})
	t.Run("validly signed with another info", func(t *testing.T) {
		enc, seal, err := HPKEEncap(w.pins.PhoneInboxPublicKey, []byte("LNWEB-INBOX-v2"))
		if err != nil {
			t.Fatal(err)
		}
		h, _ := ParseHeader(good.header)
		h.Enc = enc
		hdr := EncodeHeader(*h)
		ciphertext, err := seal(ItemAAD(hdr), []byte(proposal))
		if err != nil {
			t.Fatal(err)
		}
		_, err = Open(resign(t, hdr, ciphertext, w.signerA), w.pins, w.paired, w.inbox)
		wantCode(t, err, CodeContentOpenFailed)
	})
	t.Run("enc is not a point", func(t *testing.T) {
		h, _ := ParseHeader(good.header)
		h.Enc = make([]byte, 65)
		_, err := Open(resign(t, EncodeHeader(*h), good.ciphertext, w.signerA), w.pins, w.paired, w.inbox)
		wantCode(t, err, CodeContentOpenFailed)
	})
	t.Run("the server does not run step 6", func(t *testing.T) {
		h, _ := ParseHeader(good.header)
		h.Enc = make([]byte, 65)
		item := resign(t, EncodeHeader(*h), good.ciphertext, w.signerA)
		if _, err := VerifyForStore(item, w.pins, w.paired); err != nil {
			t.Errorf("VerifyForStore: %v", err)
		}
	})
}

func TestSealRejectsBadInput(t *testing.T) {
	w := newWorld(t)
	for name, edit := range map[string]func(*SealInput){
		"installation": func(in *SealInput) { in.InstallationID = "x" },
		"item":         func(in *SealInput) { in.ItemID = strings.ToUpper(itemID) },
		"browser":      func(in *SealInput) { in.BrowserDeviceID = "" },
		"negative":     func(in *SealInput) { in.CreatedAtMs = -1 },
		"phone key":    func(in *SealInput) { in.PhoneInboxPublicKey = in.PhoneInboxPublicKey[:64] },
	} {
		in := w.input()
		edit(&in)
		if _, err := Seal(in, w.signerA); err == nil {
			t.Errorf("%s: sealed", name)
		}
	}
}

func TestOutboxAAD(t *testing.T) {
	aad, ok := OutboxAAD(itemID, installationID)
	if !ok || len(aad) != len(DomainOutboxAAD)+36+16 || !strings.HasPrefix(string(aad), DomainOutboxAAD+itemID) {
		t.Fatalf("aad = %x, %v", aad, ok)
	}
	if _, ok := OutboxAAD(strings.ToUpper(itemID), installationID); ok {
		t.Error("an upper-case item ID was accepted")
	}
	if _, ok := OutboxAAD(itemID, "x"); ok {
		t.Error("a bad installation ID was accepted")
	}
}

// The server links this package, so it must carry no proposal parser, content schema, SQLite
// loader, embedded spec documents or text tables (D1, W19).
func TestDependenciesExcludeTheProposalParser(t *testing.T) {
	out, err := exec.CommandContext(t.Context(), "go", "list", "-deps", ".").CombinedOutput()
	if err != nil {
		t.Fatalf("go list: %v\n%s", err, out)
	}
	for _, dep := range strings.Fields(string(out)) {
		for _, banned := range []string{"internal/proposal", "internal/mirrorschema", "golang.org/x/text", "modernc.org/sqlite", "ln-web/spec", "database/sql"} {
			if strings.HasSuffix(dep, banned) || strings.Contains(dep, banned+"/") {
				t.Errorf("inboxenv depends on %s", dep)
			}
		}
	}
}
