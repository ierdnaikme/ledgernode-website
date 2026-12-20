package webpair

import (
	"crypto/ecdh"
	"crypto/rand"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

func key(t *testing.T) string {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	return specenc.EncodeB64(k.PublicKey().Bytes())
}

func b32(seed byte) string {
	b := make([]byte, 32)
	for i := range b {
		b[i] = seed + byte(i)
	}

	return specenc.EncodeB64(b)
}

type fixture struct {
	qr    PairingQR
	phone PhonePayload
}

func newFixture(t *testing.T) fixture {
	t.Helper()

	return fixture{
		qr: PairingQR{
			BrowserDeviceID: "11111111-2222-4333-8444-555555555555", BrowserLabel: "Safari on Mac",
			BrowserRecipientPublicKey: key(t), BrowserSigningPublicKey: key(t),
			Origin: "https://ln-web.example.ts.net", PairingID: b32(1), PairingSecret: b32(50),
		},
		phone: PhonePayload{
			InstallationID: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", PhoneDeviceID: "99999999-8888-4777-8666-555555555555",
			PhoneInboxPublicKey: key(t), PhoneSigningPublicKey: key(t),
		},
	}
}

func code(err error) string { return specenc.CodeOf(err) }

func TestRoundTrips(t *testing.T) {
	f := newFixture(t)
	opt := Options{}
	claim := ClaimQR{Origin: f.qr.Origin, SetupToken: b32(9)}
	if got, err := ParseClaimQR(claim.Encode(), opt); err != nil || *got != claim {
		t.Errorf("claim QR: %v %v", got, err)
	}
	req := ClaimRequest{PhoneInboxPublicKey: f.phone.PhoneInboxPublicKey, PhoneSigningPublicKey: f.phone.PhoneSigningPublicKey, SetupToken: b32(9)}
	if got, err := ParseClaimRequest(req.Encode()); err != nil || *got != req {
		t.Errorf("claim request: %v %v", got, err)
	}
	start := PairStartRequest{BrowserLabel: "Web browser", BrowserRecipientPublicKey: f.qr.BrowserRecipientPublicKey, BrowserSigningPublicKey: f.qr.BrowserSigningPublicKey}
	if got, err := ParsePairStartRequest(start.Encode()); err != nil || *got != start {
		t.Errorf("pair start: %v %v", got, err)
	}
	if got, err := ParsePairingQR(f.qr.Encode(), opt); err != nil || *got != f.qr {
		t.Errorf("pairing QR: %v %v", got, err)
	}
	if got, err := ParsePhonePayload(f.phone.Encode()); err != nil || *got != f.phone {
		t.Errorf("phone: %v %v", got, err)
	}
	mac, _ := ConfirmationMAC(f.qr, f.phone)
	complete := CompleteRequest{ConfirmationMAC: mac, Phone: f.phone}
	if got, err := ParseCompleteRequest(complete.Encode()); err != nil || *got != complete {
		t.Errorf("complete: %v %v", got, err)
	}
	for _, a := range []StatusAnswer{{State: StateWaiting}, {State: StateCancelled}, {State: StateCompleted, ConfirmationMAC: mac, Phone: f.phone}} {
		if got, err := ParseStatusAnswer(a.Encode()); err != nil || *got != a {
			t.Errorf("status %s: %v %v", a.State, got, err)
		}
	}
}

func TestEncodingIsCompactAndSorted(t *testing.T) {
	f := newFixture(t)
	text := string(f.phone.Encode())
	if !strings.HasPrefix(text, `{"installation_id":"`) || !strings.HasSuffix(text, `"protocol":"ln-web-pair","v":1}`) || strings.Contains(text, " ") {
		t.Errorf("phone payload text: %s", text)
	}
}

func TestMACBindsEveryField(t *testing.T) {
	f := newFixture(t)
	base, ok := ConfirmationMAC(f.qr, f.phone)
	if !ok {
		t.Fatal("no MAC")
	}
	if err := VerifyMAC(f.qr, f.phone, base); err != nil {
		t.Fatal(err)
	}
	other := newFixture(t)
	mutations := map[string]func(*PairingQR, *PhonePayload){
		"origin":    func(q *PairingQR, _ *PhonePayload) { q.Origin = "https://other.example.ts.net" },
		"pairingID": func(q *PairingQR, _ *PhonePayload) { q.PairingID = b32(2) },
		"deviceID":  func(q *PairingQR, _ *PhonePayload) { q.BrowserDeviceID = "11111111-2222-4333-8444-555555555556" },
		"label":     func(q *PairingQR, _ *PhonePayload) { q.BrowserLabel = "Web browser" },
		"recipient": func(q *PairingQR, _ *PhonePayload) { q.BrowserRecipientPublicKey = other.qr.BrowserRecipientPublicKey },
		"signing":   func(q *PairingQR, _ *PhonePayload) { q.BrowserSigningPublicKey = other.qr.BrowserSigningPublicKey },
		"secret":    func(q *PairingQR, _ *PhonePayload) { q.PairingSecret = b32(51) },
		"install":   func(_ *PairingQR, p *PhonePayload) { p.InstallationID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef" },
		"phoneID":   func(_ *PairingQR, p *PhonePayload) { p.PhoneDeviceID = "99999999-8888-4777-8666-555555555556" },
		"phoneSign": func(_ *PairingQR, p *PhonePayload) { p.PhoneSigningPublicKey = other.phone.PhoneSigningPublicKey },
		"phoneIn":   func(_ *PairingQR, p *PhonePayload) { p.PhoneInboxPublicKey = other.phone.PhoneInboxPublicKey },
	}
	for name, mutate := range mutations {
		q, p := f.qr, f.phone
		mutate(&q, &p)
		if err := VerifyMAC(q, p, base); code(err) != CodeMACMismatch {
			t.Errorf("%s: code %q", name, code(err))
		}
	}
	// Swapping the phone's two keys changes the MAC: the order inside canonical_phone matters.
	p := f.phone
	p.PhoneInboxPublicKey, p.PhoneSigningPublicKey = p.PhoneSigningPublicKey, p.PhoneInboxPublicKey
	if err := VerifyMAC(f.qr, p, base); code(err) != CodeMACMismatch {
		t.Error("swapped keys verified")
	}
	if err := VerifyMAC(f.qr, f.phone, base[:42]); code(err) != CodeBadMAC {
		t.Errorf("short MAC: %q", code(err))
	}
	if err := CheckOrigin(f.qr, "https://other.example.ts.net"); code(err) != CodeOriginMismatch {
		t.Error("origin mismatch")
	}
	if err := CheckOrigin(f.qr, f.qr.Origin); err != nil {
		t.Error(err)
	}
}

func TestMACKnownAnswerStructure(t *testing.T) {
	// canonical_phone puts the signing key before the inbox key.
	f := newFixture(t)
	want := specenc.FrameAll("1", "ln-web-pair", f.phone.InstallationID, f.phone.PhoneDeviceID,
		f.phone.PhoneSigningPublicKey, f.phone.PhoneInboxPublicKey)
	if string(CanonicalPhone(f.phone)) != string(want) {
		t.Error("canonical phone")
	}
	input := MACInput(f.qr, f.phone)
	if !strings.HasPrefix(string(input), MACDomain+"\x00\x00") {
		t.Error("MAC input must start with the domain string and a frame")
	}
}

func set(t *testing.T, text, old, new string) []byte {
	t.Helper()
	if !strings.Contains(text, old) {
		t.Fatalf("%q not in %s", old, text)
	}

	return []byte(strings.Replace(text, old, new, 1))
}

func TestParseCodes(t *testing.T) {
	f := newFixture(t)
	qr := string(f.qr.Encode())
	phone := string(f.phone.Encode())
	mac, _ := ConfirmationMAC(f.qr, f.phone)
	complete := string(CompleteRequest{ConfirmationMAC: mac, Phone: f.phone}.Encode())
	opt := Options{}
	cases := []struct {
		name string
		got  error
		want string
	}{
		{"qr not json", second(ParsePairingQR([]byte("x"), opt)), CodeMalformed},
		{"qr trailing", second(ParsePairingQR([]byte(qr+" {}"), opt)), CodeMalformed},
		{"qr duplicate", second(ParsePairingQR(set(t, qr, `"v":1}`, `"v":1,"v":1}`), opt)), CodeMalformed},
		{"qr unknown member", second(ParsePairingQR(set(t, qr, `"v":1}`, `"v":1,"x":1}`), opt)), CodeMalformed},
		{"qr missing member", second(ParsePairingQR(set(t, qr, `,"v":1}`, `}`), opt)), CodeMalformed},
		{"qr case", second(ParsePairingQR(set(t, qr, `"origin"`, `"Origin"`), opt)), CodeMalformed},
		{"qr v float", second(ParsePairingQR(set(t, qr, `"v":1`, `"v":1.0`), opt)), CodeMalformed},
		{"qr v exponent", second(ParsePairingQR(set(t, qr, `"v":1`, `"v":1e0`), opt)), CodeMalformed},
		{"qr v string", second(ParsePairingQR(set(t, qr, `"v":1`, `"v":"1"`), opt)), CodeMalformed},
		{"qr v 2", second(ParsePairingQR(set(t, qr, `"v":1`, `"v":2`), opt)), CodeUnsupported},
		{"qr protocol", second(ParsePairingQR(set(t, qr, `"ln-web-pair"`, `"ln-web-claim"`), opt)), CodeUnsupported},
		{"qr origin http", second(ParsePairingQR(set(t, qr, `https://ln`, `http://ln`), opt)), CodeBadOrigin},
		{"qr origin loopback only in tests", second(ParsePairingQR(set(t, qr, f.qr.Origin, `http://localhost:8080`), opt)), CodeBadOrigin},
		{"qr bad device id", second(ParsePairingQR(set(t, qr, f.qr.BrowserDeviceID, `NOT-A-UUID`), opt)), CodeBadID},
		{"qr bad pairing id", second(ParsePairingQR(set(t, qr, f.qr.PairingID, f.qr.PairingID[:42]), opt)), CodeBadID},
		{"qr bad secret", second(ParsePairingQR(set(t, qr, f.qr.PairingSecret, f.qr.PairingSecret[:42]), opt)), CodeBadSecret},
		{"qr bad label", second(ParsePairingQR(set(t, qr, `Safari on Mac`, `Safari on Mac `), opt)), CodeBadLabel},
		{"qr bad key", second(ParsePairingQR(set(t, qr, f.qr.BrowserRecipientPublicKey, specenc.EncodeB64(make([]byte, 65))), opt)), CodeBadKey},
		{"phone bad installation", second(ParsePhonePayload(set(t, phone, f.phone.InstallationID, `x`))), CodeBadID},
		{"phone unsupported", second(ParsePhonePayload(set(t, phone, `"v":1`, `"v":3`))), CodeUnsupported},
		{"complete bad mac", second(ParseCompleteRequest(set(t, complete, mac, mac[:42]))), CodeBadMAC},
		{"complete mac padded", second(ParseCompleteRequest(set(t, complete, mac, mac+"="))), CodeBadMAC},
		{"complete phone malformed", second(ParseCompleteRequest(set(t, complete, `"v":1}}`, `}}`))), CodeMalformed},
		{"complete extra", second(ParseCompleteRequest(set(t, complete, `{"confirmation_mac"`, `{"x":1,"confirmation_mac"`))), CodeMalformed},
		{"complete bad phone key", second(ParseCompleteRequest(set(t, complete, f.phone.PhoneInboxPublicKey, specenc.EncodeB64(make([]byte, 65))))), CodeBadKey},
		{"status unknown state", second(ParseStatusAnswer([]byte(`{"state":"done"}`))), CodeMalformed},
		{"status waiting with extra", second(ParseStatusAnswer([]byte(`{"confirmation_mac":"x","state":"waiting"}`))), CodeMalformed},
		{"status completed without phone", second(ParseStatusAnswer([]byte(`{"state":"completed"}`))), CodeMalformed},
		{"status completed bad mac", second(ParseStatusAnswer(set(t, string(StatusAnswer{State: StateCompleted, ConfirmationMAC: mac, Phone: f.phone}.Encode()), mac, `short`))), CodeBadMAC},
		{"oversized", second(ParsePhonePayload([]byte(`{"x":"` + strings.Repeat("a", MaxPayload) + `"}`))), CodeMalformed},
	}
	for _, c := range cases {
		if got := code(c.got); got != c.want {
			t.Errorf("%s: code %q, want %q", c.name, got, c.want)
		}
	}
	loop := Options{AllowLoopbackOrigin: true}
	if _, err := ParsePairingQR(set(t, qr, f.qr.Origin, `http://localhost:8080`), loop); err != nil {
		t.Errorf("loopback origin with the test option: %v", err)
	}
}

func second[T any](_ T, err error) error { return err }

func TestPhoneEquality(t *testing.T) {
	f := newFixture(t)
	other := f.phone
	other.PhoneDeviceID = "99999999-8888-4777-8666-555555555556"
	if !f.phone.Equal(f.phone) || f.phone.Equal(other) {
		t.Error("Equal")
	}
	// The same values in a different JSON member order and with whitespace parse to equal payloads.
	reordered := `{ "v":1, "protocol":"ln-web-pair", "phone_signing_public_key":"` + f.phone.PhoneSigningPublicKey +
		`", "phone_inbox_public_key":"` + f.phone.PhoneInboxPublicKey + `", "phone_device_id":"` + f.phone.PhoneDeviceID +
		`", "installation_id":"` + f.phone.InstallationID + `" }`
	got, err := ParsePhonePayload([]byte(reordered))
	if err != nil || !got.Equal(f.phone) {
		t.Errorf("reordered payload: %v %v", got, err)
	}
}
