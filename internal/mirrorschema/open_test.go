package mirrorschema

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"errors"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

const (
	testInstallation = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	testDevice       = "11111111-2222-4333-8444-555555555555"
)

type openRig struct {
	phone *ecdsa.PrivateKey
	key   *ecdh.PrivateKey
	pins  mirrorenv.Pins
	self  mirrorenv.Self
}

func newOpenRig(t *testing.T) *openRig {
	t.Helper()
	phone, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := phone.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	return &openRig{
		phone: phone, key: key,
		pins: mirrorenv.Pins{InstallationID: testInstallation, PhoneSigningPublicKey: pub},
		self: mirrorenv.Self{DeviceID: testDevice, RecipientKey: key},
	}
}

func (r *openRig) seal(t *testing.T, content []byte, version int64, minor int) []byte {
	t.Helper()
	env, err := mirrorenv.Seal(mirrorenv.SealInput{
		InstallationID: testInstallation, Version: version, CreatedAtMs: 1, Minor: minor, Content: content,
		Recipients: []mirrorenv.BrowserKey{{DeviceID: testDevice, PublicKey: r.key.PublicKey().Bytes()}},
	}, r.phone)
	if err != nil {
		t.Fatal(err)
	}

	return env
}

func TestOpenEnvelopeRoundTrip(t *testing.T) {
	r := newOpenRig(t)
	content := marshal(t, fixtureDoc(t, 1))
	env := r.seal(t, content, 3, 1)
	out, err := OpenEnvelope(env, r.pins, r.self, mirrorenv.State{}, SupportedMinor)
	if err != nil {
		t.Fatal(err)
	}
	if string(out.Content) != string(content) || out.Header.Version != 3 || len(out.Mirror.Tables) != 12 ||
		len(out.Mirror.Tables["transactions"]) != 215 {
		t.Errorf("result: %d tables, version %d", len(out.Mirror.Tables), out.Header.Version)
	}
	if m := CompareAnchors(out.Mirror.Anchors, ComputeAnchors(out.Mirror)); len(m) != 0 {
		t.Errorf("anchors: %v", m)
	}
	// A 1.0 reader of the same envelope loads the 1.0 tables only.
	old, err := OpenEnvelope(env, r.pins, r.self, mirrorenv.State{}, 0)
	if err != nil || len(old.Mirror.Tables) != 9 {
		t.Errorf("1.0 reader: %v", err)
	}
	// The same bytes as the cached envelope are a no-op: no content, no mirror.
	same, err := OpenEnvelope(env, r.pins, r.self, mirrorenv.State{HighestVersion: 3, Cached: env}, SupportedMinor)
	if err != nil || !same.NoOp || same.Mirror != nil || same.Content != nil {
		t.Errorf("no-op: %v", err)
	}
}

func TestOpenEnvelopeStep11(t *testing.T) {
	r := newOpenRig(t)
	good := string(marshal(t, fixtureDoc(t, 1)))
	open := func(content string) (*Opened, error) {
		return OpenEnvelope(r.seal(t, []byte(content), 4, 1), r.pins, r.self, mirrorenv.State{}, SupportedMinor)
	}
	for name, content := range map[string]string{
		"not an object": `[1,2]`,
		"extra member":  strings.Replace(good, `"base_currency":"EUR"`, `"base_currency":"EUR","extra":1`, 1),
		"duplicate":     strings.Replace(good, `"base_currency":"EUR"`, `"base_currency":"EUR","base_currency":"EUR"`, 1),
	} {
		out, err := open(content)
		if specenc.CodeOf(err) != CodeMalformed {
			t.Errorf("%s: %v", name, err)
		}
		// The header is still returned, so the browser can store the highest version seen.
		if out == nil || out.Header == nil || out.Header.Version != 4 {
			t.Errorf("%s: no header after a step 11 failure", name)
		}
	}
	negative := strings.Replace(good, `"side":"debit","amount_minor":`, `"side":"debit","amount_minor":-`, 1)
	if negative == good {
		t.Fatal("no entry edited")
	}
	_, err := open(negative)
	var e *specenc.Error
	if !errors.As(err, &e) || e.Code != CodeConstraint || e.Table != "ledger_entries" {
		t.Errorf("constraint: %v", err)
	}
	// A failure before step 11 keeps its own code and still returns nothing for a bad envelope.
	if out, err := OpenEnvelope([]byte("short"), r.pins, r.self, mirrorenv.State{}, SupportedMinor); out != nil || specenc.CodeOf(err) != mirrorenv.CodeEnvelopeMalformed {
		t.Errorf("bad envelope: %v", err)
	}
}
