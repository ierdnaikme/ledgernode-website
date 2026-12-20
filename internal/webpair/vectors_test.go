package webpair

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// These tests read spec/vectors on their own. They do not call the generator.

type vectorCase struct {
	Name    string         `json:"name"`
	Kind    string         `json:"kind"`
	Input   string         `json:"input"`
	Options map[string]any `json:"options"`
	Expect  struct {
		OK     bool           `json:"ok"`
		Code   string         `json:"code"`
		Fields map[string]any `json:"fields"`
	} `json:"expect"`
}

func load(t *testing.T, name string, into any) {
	t.Helper()
	b, err := os.ReadFile("../../spec/vectors/" + name) //nolint:gosec // fixed test paths
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, into); err != nil {
		t.Fatal(err)
	}
}

func phoneMap(p PhonePayload) map[string]any {
	return map[string]any{
		"installation_id": p.InstallationID, "phone_device_id": p.PhoneDeviceID,
		"phone_inbox_public_key": p.PhoneInboxPublicKey, "phone_signing_public_key": p.PhoneSigningPublicKey,
	}
}

// parseKind parses an input and returns the members as a map, or the error.
func parseKind(c vectorCase) (map[string]any, []byte, error) {
	opt := Options{AllowLoopbackOrigin: c.Options["allow_loopback_origin"] == true}
	in := []byte(c.Input)
	switch c.Kind {
	case "claim_qr":
		v, err := ParseClaimQR(in, opt)
		if err != nil {
			return nil, nil, err
		}

		return map[string]any{"origin": v.Origin, "setup_token": v.SetupToken}, v.Encode(), nil
	case "claim_request":
		v, err := ParseClaimRequest(in)
		if err != nil {
			return nil, nil, err
		}

		return map[string]any{"phone_inbox_public_key": v.PhoneInboxPublicKey, "phone_signing_public_key": v.PhoneSigningPublicKey, "setup_token": v.SetupToken}, v.Encode(), nil
	case "pair_start_request":
		v, err := ParsePairStartRequest(in)
		if err != nil {
			return nil, nil, err
		}

		return map[string]any{"browser_label": v.BrowserLabel, "browser_recipient_public_key": v.BrowserRecipientPublicKey, "browser_signing_public_key": v.BrowserSigningPublicKey}, v.Encode(), nil
	case "pairing_qr":
		v, err := ParsePairingQR(in, opt)
		if err != nil {
			return nil, nil, err
		}

		return map[string]any{
			"browser_device_id": v.BrowserDeviceID, "browser_label": v.BrowserLabel, "browser_recipient_public_key": v.BrowserRecipientPublicKey,
			"browser_signing_public_key": v.BrowserSigningPublicKey, "origin": v.Origin, "pairing_id": v.PairingID, "pairing_secret": v.PairingSecret,
		}, v.Encode(), nil
	case "phone_payload":
		v, err := ParsePhonePayload(in)
		if err != nil {
			return nil, nil, err
		}

		return phoneMap(*v), v.Encode(), nil
	case "complete_request":
		v, err := ParseCompleteRequest(in)
		if err != nil {
			return nil, nil, err
		}

		return map[string]any{"confirmation_mac": v.ConfirmationMAC, "phone": phoneMap(v.Phone)}, v.Encode(), nil
	case "status_answer":
		v, err := ParseStatusAnswer(in)
		if err != nil {
			return nil, nil, err
		}
		if v.State != StateCompleted {
			return map[string]any{"state": v.State}, v.Encode(), nil
		}

		return map[string]any{"state": v.State, "confirmation_mac": v.ConfirmationMAC, "phone": phoneMap(v.Phone)}, v.Encode(), nil
	}
	t := "unknown kind " + c.Kind
	panic(t)
}

func runCases(t *testing.T, cases []vectorCase) {
	t.Helper()
	if len(cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range cases {
		fields, encoded, err := parseKind(c)
		if !c.Expect.OK {
			if got := specenc.CodeOf(err); got != c.Expect.Code {
				t.Errorf("%s: code %q (%v), want %q", c.Name, got, err, c.Expect.Code)
			}

			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)

			continue
		}
		if !reflect.DeepEqual(fields, c.Expect.Fields) {
			t.Errorf("%s: fields %v, want %v", c.Name, fields, c.Expect.Fields)
		}
		// A valid input in canonical form is what the encoder writes.
		if !strings.Contains(c.Name, "reordered") && string(encoded) != c.Input && c.Options == nil {
			t.Errorf("%s: encoder writes %s", c.Name, encoded)
		}
	}
}

func TestClaimVectors(t *testing.T) {
	var f struct {
		Cases []vectorCase `json:"cases"`
	}
	load(t, "claim-v1.json", &f)
	runCases(t, f.Cases)
}

type macSection struct {
	PairingQR     string `json:"pairing_qr"`
	PhonePayload  string `json:"phone_payload"`
	Domain        string `json:"domain"`
	SecretHex     string `json:"pairing_secret_hex"`
	CanonicalBHex string `json:"canonical_browser_hex"`
	CanonicalPHex string `json:"canonical_phone_hex"`
	MACInputHex   string `json:"mac_input_hex"`
	MAC           string `json:"confirmation_mac"`
}

type pairFile struct {
	Cases     []vectorCase `json:"cases"`
	MAC       macSection   `json:"mac"`
	Mutations []struct {
		Name            string `json:"name"`
		PairingQR       string `json:"pairing_qr"`
		PhonePayload    string `json:"phone_payload"`
		ConfirmationMAC string `json:"confirmation_mac"`
	} `json:"mac_mutations"`
	Checks []struct {
		Name            string `json:"name"`
		PairingQR       string `json:"pairing_qr"`
		PhonePayload    string `json:"phone_payload"`
		ConfirmationMAC string `json:"confirmation_mac"`
		Expect          struct {
			OK   bool   `json:"ok"`
			Code string `json:"code"`
		} `json:"expect"`
	} `json:"mac_checks"`
	Origins []struct {
		Name         string `json:"name"`
		PairingQR    string `json:"pairing_qr"`
		PinnedOrigin string `json:"pinned_origin"`
		Expect       struct {
			OK   bool   `json:"ok"`
			Code string `json:"code"`
		} `json:"expect"`
	} `json:"origin_checks"`
}

func TestPairingVectors(t *testing.T) {
	var f pairFile
	load(t, "pair-v1.json", &f)
	runCases(t, f.Cases)
}

// frame and the MAC are spelled out here, independently of mac.go.
func frame(s string) []byte {
	out := make([]byte, 4, 4+len(s))
	binary.BigEndian.PutUint32(out, uint32(len(s))) //nolint:gosec // short test strings
	return append(out, s...)
}

func fields(t *testing.T, text string) map[string]string {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(text), &m); err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for k, v := range m {
		switch x := v.(type) {
		case string:
			out[k] = x
		case float64:
			out[k] = "1"
		}
	}

	return out
}

func independentMAC(t *testing.T, qrText, phoneText string) (canonicalB, canonicalP, input, mac []byte) {
	t.Helper()
	q, p := fields(t, qrText), fields(t, phoneText)
	cat := func(parts ...string) []byte {
		var b []byte
		for _, s := range parts {
			b = append(b, frame(s)...)
		}

		return b
	}
	canonicalB = cat("1", q["protocol"], q["origin"], q["pairing_id"], q["browser_device_id"], q["browser_label"], q["browser_recipient_public_key"], q["browser_signing_public_key"])
	canonicalP = cat("1", p["protocol"], p["installation_id"], p["phone_device_id"], p["phone_signing_public_key"], p["phone_inbox_public_key"])
	input = append(append([]byte("LNWEB-PAIR-CONFIRM-v1"), frame(string(canonicalB))...), frame(string(canonicalP))...)
	secret, ok := specenc.DecodeB64(q["pairing_secret"], 32)
	if !ok {
		t.Fatal("pairing secret")
	}
	h := hmac.New(sha256.New, secret)
	h.Write(input)

	return canonicalB, canonicalP, input, h.Sum(nil)
}

func TestMACKnownAnswer(t *testing.T) {
	var f pairFile
	load(t, "pair-v1.json", &f)
	m := f.MAC
	b, p, in, mac := independentMAC(t, m.PairingQR, m.PhonePayload)
	if hex.EncodeToString(b) != m.CanonicalBHex || hex.EncodeToString(p) != m.CanonicalPHex || hex.EncodeToString(in) != m.MACInputHex {
		t.Error("canonical encodings differ from the vector")
	}
	if specenc.EncodeB64(mac) != m.MAC || m.Domain != "LNWEB-PAIR-CONFIRM-v1" {
		t.Errorf("MAC %s, vector %s", specenc.EncodeB64(mac), m.MAC)
	}
	secret, _ := specenc.DecodeB64(fields(t, m.PairingQR)["pairing_secret"], 32)
	if hex.EncodeToString(secret) != m.SecretHex {
		t.Error("secret differs")
	}
	// The package under test agrees.
	qr, _ := ParsePairingQR([]byte(m.PairingQR), Options{})
	phone, _ := ParsePhonePayload([]byte(m.PhonePayload))
	if got, _ := ConfirmationMAC(*qr, *phone); got != m.MAC {
		t.Errorf("ConfirmationMAC = %s", got)
	}
}

func TestMACMutationsEachChangeTheMAC(t *testing.T) {
	var f pairFile
	load(t, "pair-v1.json", &f)
	if len(f.Mutations) < 12 {
		t.Fatalf("%d mutations", len(f.Mutations))
	}
	seen := map[string]bool{f.MAC.MAC: true}
	for _, m := range f.Mutations {
		_, _, _, mac := independentMAC(t, m.PairingQR, m.PhonePayload)
		if specenc.EncodeB64(mac) != m.ConfirmationMAC {
			t.Errorf("%s: MAC differs from the vector", m.Name)
		}
		if seen[m.ConfirmationMAC] {
			t.Errorf("%s: MAC equals another case's", m.Name)
		}
		seen[m.ConfirmationMAC] = true
		qr, err := ParsePairingQR([]byte(m.PairingQR), Options{})
		if err != nil {
			t.Fatal(m.Name, err)
		}
		phone, err := ParsePhonePayload([]byte(m.PhonePayload))
		if err != nil {
			t.Fatal(m.Name, err)
		}
		if err := VerifyMAC(*qr, *phone, m.ConfirmationMAC); err != nil {
			t.Errorf("%s: own MAC: %v", m.Name, err)
		}
		if err := VerifyMAC(*qr, *phone, f.MAC.MAC); specenc.CodeOf(err) != CodeMACMismatch {
			t.Errorf("%s: base MAC against the mutated pair: %v", m.Name, err)
		}
	}
}

func TestMACChecksAndOriginChecks(t *testing.T) {
	var f pairFile
	load(t, "pair-v1.json", &f)
	for _, c := range f.Checks {
		qr, err := ParsePairingQR([]byte(c.PairingQR), Options{})
		if err != nil {
			t.Fatal(err)
		}
		phone, err := ParsePhonePayload([]byte(c.PhonePayload))
		if err != nil {
			t.Fatal(err)
		}
		err = VerifyMAC(*qr, *phone, c.ConfirmationMAC)
		if c.Expect.OK != (err == nil) || (!c.Expect.OK && specenc.CodeOf(err) != c.Expect.Code) {
			t.Errorf("%s: %v, want ok=%v %s", c.Name, err, c.Expect.OK, c.Expect.Code)
		}
	}
	for _, c := range f.Origins {
		qr, err := ParsePairingQR([]byte(c.PairingQR), Options{})
		if err != nil {
			t.Fatal(err)
		}
		err = CheckOrigin(*qr, c.PinnedOrigin)
		if c.Expect.OK != (err == nil) || (!c.Expect.OK && specenc.CodeOf(err) != c.Expect.Code) {
			t.Errorf("%s: %v", c.Name, err)
		}
	}
}
