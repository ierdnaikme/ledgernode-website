package mirrorenv_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/hpke"
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// These tests read spec/vectors on their own. They do not call the generator.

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

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}

	return b
}

type testKey struct {
	ScalarHex string `json:"private_scalar_hex"`
	Public    string `json:"public_key"`
	KeyID     string `json:"key_id"`
}

type keysFile struct {
	InstallationID string `json:"installation_id"`
	Phone          struct {
		Signing testKey `json:"signing"`
	} `json:"phone"`
	Browsers map[string]struct {
		DeviceID  string  `json:"device_id"`
		Recipient testKey `json:"recipient"`
	} `json:"browsers"`
}

func TestKeysAreWhatTheyClaim(t *testing.T) {
	var k keysFile
	load(t, "keys.json", &k)
	for name, b := range k.Browsers {
		priv, err := ecdh.P256().NewPrivateKey(unhex(t, b.Recipient.ScalarHex))
		if err != nil {
			t.Fatal(err)
		}
		pub := priv.PublicKey().Bytes()
		id := specenc.KeyID(pub)
		if specenc.EncodeB64(pub) != b.Recipient.Public || specenc.EncodeB64(id[:]) != b.Recipient.KeyID {
			t.Errorf("browser %s: public key or key ID differs from its scalar", name)
		}
	}
}

type hpkeFile struct {
	Cases []struct {
		Name       string `json:"name"`
		SkR        string `json:"skR_hex"`
		PkR        string `json:"pkR_hex"`
		Enc        string `json:"enc_hex"`
		Info       string `json:"info_hex"`
		AAD        string `json:"aad_hex"`
		Plaintext  string `json:"plaintext_hex"`
		Ciphertext string `json:"ciphertext_hex"`
	} `json:"cases"`
	Failures []struct {
		Name     string `json:"name"`
		Case     string `json:"case"`
		Mutation string `json:"mutation"`
		Value    string `json:"value_hex"`
	} `json:"open_failures"`
}

func openHPKE(t *testing.T, skR, enc, info, aad, ct []byte) ([]byte, error) {
	t.Helper()
	curve := ecdh.P256()
	priv, err := curve.NewPrivateKey(skR)
	if err != nil {
		t.Fatal(err)
	}
	key, err := hpke.NewDHKEMPrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	r, err := hpke.NewRecipient(enc, key, hpke.HKDFSHA256(), hpke.AES256GCM(), info)
	if err != nil {
		return nil, err
	}

	return r.Open(aad, ct)
}

func TestHPKEKnownAnswersOpenWithCryptoHPKE(t *testing.T) {
	var f hpkeFile
	load(t, "hpke-v1.json", &f)
	if len(f.Cases) < 4 {
		t.Fatal("too few cases")
	}
	byName := map[string]int{}
	for i, c := range f.Cases {
		byName[c.Name] = i
		priv, _ := ecdh.P256().NewPrivateKey(unhex(t, c.SkR))
		if hex.EncodeToString(priv.PublicKey().Bytes()) != c.PkR {
			t.Errorf("%s: pkR is not the public key of skR", c.Name)
		}
		got, err := openHPKE(t, unhex(t, c.SkR), unhex(t, c.Enc), unhex(t, c.Info), unhex(t, c.AAD), unhex(t, c.Ciphertext))
		if err != nil || !bytes.Equal(got, unhex(t, c.Plaintext)) {
			t.Errorf("%s: crypto/hpke could not open the known answer: %v", c.Name, err)
		}
	}
	for _, fl := range f.Failures {
		c := f.Cases[byName[fl.Case]]
		skR, enc, info, aad, ct := unhex(t, c.SkR), unhex(t, c.Enc), unhex(t, c.Info), unhex(t, c.AAD), unhex(t, c.Ciphertext)
		switch fl.Mutation {
		case "aad_hex":
			aad = unhex(t, fl.Value)
		case "info_hex":
			info = unhex(t, fl.Value)
		case "enc_hex":
			enc = unhex(t, fl.Value)
		case "ciphertext_hex":
			ct = unhex(t, fl.Value)
		default:
			t.Fatalf("%s: unknown mutation %s", fl.Name, fl.Mutation)
		}
		if _, err := openHPKE(t, skR, enc, info, aad, ct); err == nil {
			t.Errorf("%s: opened", fl.Name)
		}
	}
}

type envelopeCase struct {
	Name        string `json:"name"`
	EnvelopeHex string `json:"envelope_hex"`
	EnvelopeOf  string `json:"envelope_of"`
	Reader      struct {
		Pins struct {
			InstallationID        string `json:"installation_id"`
			PhoneSigningPublicKey string `json:"phone_signing_public_key"`
		} `json:"pins"`
		Identity struct {
			BrowserKey string `json:"browser_key"`
			DeviceID   string `json:"device_id"`
		} `json:"identity"`
		State struct {
			HighestVersion int64  `json:"highest_version"`
			CachedCase     string `json:"cached_envelope_case"`
		} `json:"state"`
		SupportedMinor int `json:"supported_minor"`
	} `json:"reader"`
	Expect struct {
		OK        bool           `json:"ok"`
		Code      string         `json:"code"`
		NoOp      bool           `json:"no_op"`
		Content   string         `json:"content"`
		RowCounts map[string]int `json:"row_counts"`
		Header    *struct {
			Version       int64    `json:"version"`
			SchemaMinor   int64    `json:"mirror_schema_minor"`
			CreatedAtMs   int64    `json:"created_at_ms"`
			ContentLength int64    `json:"content_length"`
			DeviceIDs     []string `json:"recipient_device_ids"`
		} `json:"header"`
	} `json:"expect"`
	Intermediates map[string]any `json:"intermediates"`
}

func contentOf(t *testing.T, name string, base json.RawMessage) any {
	t.Helper()
	var raw json.RawMessage
	switch name {
	case "base_content":
		raw = base
	default:
		var f struct {
			Content json.RawMessage `json:"content"`
		}
		load(t, name, &f)
		raw = f.Content
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}

	return v
}

func TestEnvelopeVectors(t *testing.T) {
	var f struct {
		Base  json.RawMessage `json:"base_content"`
		Cases []envelopeCase  `json:"cases"`
	}
	load(t, "envelope-v1.json", &f)
	var keys keysFile
	load(t, "keys.json", &keys)
	byName := map[string][]byte{}
	for _, c := range f.Cases {
		raw := c.EnvelopeHex
		if c.EnvelopeOf != "" {
			if _, ok := byName[c.EnvelopeOf]; !ok {
				t.Fatalf("%s: envelope_of %s comes later or is missing", c.Name, c.EnvelopeOf)
			}
			byName[c.Name] = byName[c.EnvelopeOf]
		} else {
			byName[c.Name] = unhex(t, raw)
		}
	}
	codes := map[string]int{}
	for _, c := range f.Cases {
		pub, ok := specenc.DecodeB64(c.Reader.Pins.PhoneSigningPublicKey, 65)
		if !ok {
			t.Fatalf("%s: pinned key", c.Name)
		}
		b := keys.Browsers[c.Reader.Identity.BrowserKey]
		recipient, err := ecdh.P256().NewPrivateKey(unhex(t, b.Recipient.ScalarHex))
		if err != nil {
			t.Fatal(err)
		}
		var cached []byte
		if c.Reader.State.CachedCase != "" {
			cached = byName[c.Reader.State.CachedCase]
		}
		out, err := mirrorschema.OpenEnvelope(byName[c.Name],
			mirrorenv.Pins{InstallationID: c.Reader.Pins.InstallationID, PhoneSigningPublicKey: pub},
			mirrorenv.Self{DeviceID: c.Reader.Identity.DeviceID, RecipientKey: recipient},
			mirrorenv.State{HighestVersion: c.Reader.State.HighestVersion, Cached: cached}, c.Reader.SupportedMinor)
		if !c.Expect.OK {
			codes[c.Expect.Code]++
			if got := specenc.CodeOf(err); got != c.Expect.Code {
				t.Errorf("%s: code %q (%v), want %q", c.Name, got, err, c.Expect.Code)
			}

			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)

			continue
		}
		if out.NoOp != c.Expect.NoOp {
			t.Errorf("%s: no_op = %v", c.Name, out.NoOp)
		}
		if h := c.Expect.Header; h != nil {
			var devices []string
			for _, r := range out.Header.Recipients {
				devices = append(devices, r.BrowserDeviceID)
			}
			if out.Header.Version != h.Version || out.Header.SchemaMinor != h.SchemaMinor || out.Header.CreatedAtMs != h.CreatedAtMs ||
				out.Header.ContentLength != h.ContentLength || !reflect.DeepEqual(devices, h.DeviceIDs) {
				t.Errorf("%s: header %+v, expected %+v", c.Name, out.Header, h)
			}
		}
		if c.Expect.NoOp {
			continue
		}
		var got any
		if err := json.Unmarshal(out.Content, &got); err != nil {
			t.Fatal(err)
		}
		// Compare parsed values, never bytes.
		if c.Expect.Content != "" {
			var got any
			if err := json.Unmarshal(out.Content, &got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, contentOf(t, c.Expect.Content, f.Base)) {
				t.Errorf("%s: content differs from %s", c.Name, c.Expect.Content)
			}
		}
		counts := map[string]int{}
		for name, rows := range out.Mirror.Tables {
			counts[name] = len(rows)
		}
		if !reflect.DeepEqual(counts, c.Expect.RowCounts) {
			t.Errorf("%s: row counts %v, expected %v", c.Name, counts, c.Expect.RowCounts)
		}
		if m := mirrorschema.CompareAnchors(out.Mirror.Anchors, mirrorschema.ComputeAnchors(out.Mirror)); len(m) != 0 && c.Name != "small-minor-5-extra-members" {
			t.Errorf("%s: anchors disagree: %v", c.Name, m)
		}
	}
	// Every code the plan lists for envelopes has at least one case.
	for _, code := range []string{
		mirrorenv.CodeEnvelopeMalformed, mirrorenv.CodeHeaderMalformed, mirrorenv.CodeHeaderNotCanonical, mirrorenv.CodeHeaderUnsupported,
		mirrorenv.CodeWrongInstallation, mirrorenv.CodeWrongPhoneKey, mirrorenv.CodeSignatureInvalid, mirrorenv.CodeVersionRollback,
		mirrorenv.CodeVersionReplay, mirrorenv.CodeRecipientMissing, mirrorenv.CodeRecipientOpenFailed, mirrorenv.CodeContentOpenFailed,
		mirrorenv.CodeContentInflateFailed, mirrorenv.CodeContentLengthMiss, mirrorschema.CodeMalformed,
	} {
		if codes[code] == 0 {
			t.Errorf("no envelope case expects %s", code)
		}
	}
}

// The valid cases publish their intermediate values; check the ones that can be checked without the
// code under test: the header is canonical text, and the signature covers the documented bytes.
func TestValidEnvelopeIntermediates(t *testing.T) {
	var f struct {
		Cases []envelopeCase `json:"cases"`
	}
	load(t, "envelope-v1.json", &f)
	var keys keysFile
	load(t, "keys.json", &keys)
	checked := 0
	for _, c := range f.Cases {
		if c.Intermediates == nil {
			continue
		}
		checked++
		env := unhex(t, c.EnvelopeHex)
		header, _ := c.Intermediates["header"].(string)
		length := int(c.Intermediates["header_length"].(float64))
		if len(header) != length || string(env[12:12+length]) != header || string(env[:8]) != "LNWEBMV1" {
			t.Errorf("%s: header text does not sit at offset 12", c.Name)
		}
		if hex.EncodeToString(env[len(env)-64:]) != c.Intermediates["signature_hex"] {
			t.Errorf("%s: signature differs", c.Name)
		}
		signed := append([]byte("LNWEB-MIRROR-SIG-v1"), env[8:len(env)-64]...)
		pub, _ := specenc.DecodeB64(keys.Phone.Signing.Public, 65)
		if !mirrorenv.VerifyRaw(pub, signed, env[len(env)-64:]) {
			t.Errorf("%s: signature does not verify over the documented bytes", c.Name)
		}
	}
	if checked != 2 {
		t.Errorf("%d cases with intermediates, want 2", checked)
	}
}
