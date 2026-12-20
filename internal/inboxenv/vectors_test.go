package inboxenv_test

import (
	"crypto/ecdh"
	"crypto/hpke"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv/fixedseal"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// These tests read spec/vectors on their own. They do not call the generator.

func loadVector(t *testing.T, name string, into any) {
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

type browserVector struct {
	BrowserKey       string `json:"browser_key"`
	DeviceID         string `json:"device_id"`
	SigningPublicKey string `json:"signing_public_key"`
}

type keysFile struct {
	Phone struct {
		Inbox struct {
			PrivateScalarHex string `json:"private_scalar_hex"`
		} `json:"inbox"`
	} `json:"phone"`
	Browsers map[string]struct {
		Recipient struct {
			PrivateScalarHex string `json:"private_scalar_hex"`
		} `json:"recipient"`
	} `json:"browsers"`
}

func lookup(t *testing.T, list []browserVector) inboxenv.BrowserLookup {
	t.Helper()
	byID := map[string]inboxenv.Browser{}
	for _, b := range list {
		key, ok := specenc.DecodeB64(b.SigningPublicKey, 65)
		if !ok {
			t.Fatalf("bad key of %s", b.BrowserKey)
		}
		byID[b.DeviceID] = inboxenv.Browser{DeviceID: b.DeviceID, SigningPublicKey: key}
	}

	return func(id string) (inboxenv.Browser, bool) { b, ok := byID[id]; return b, ok }
}

func TestInboxVectors(t *testing.T) {
	var f struct {
		Reader struct {
			InstallationID      string          `json:"installation_id"`
			PhoneInboxPublicKey string          `json:"phone_inbox_public_key"`
			Paired              []browserVector `json:"paired_browsers"`
		} `json:"reader"`
		Server struct {
			Registered []browserVector `json:"registered_browsers"`
		} `json:"server"`
		Cases []struct {
			Name     string `json:"name"`
			ItemHex  string `json:"item_hex"`
			PostedBy string `json:"posted_by"`
			Expect   struct {
				OK     bool   `json:"ok"`
				Step   int    `json:"step"`
				Code   string `json:"code"`
				Header *struct {
					ItemID          string `json:"item_id"`
					BrowserDeviceID string `json:"browser_device_id"`
					CreatedAtMs     int64  `json:"created_at_ms"`
				} `json:"header"`
				Proposal string `json:"proposal"`
			} `json:"expect"`
			Server struct {
				Catches bool   `json:"catches"`
				Code    string `json:"code"`
			} `json:"server"`
		} `json:"cases"`
	}
	loadVector(t, "inbox-v1.json", &f)
	var keys keysFile
	loadVector(t, "keys.json", &keys)
	inboxKey, err := ecdh.P256().NewPrivateKey(unhex(t, keys.Phone.Inbox.PrivateScalarHex))
	if err != nil {
		t.Fatal(err)
	}
	pubKey, _ := specenc.DecodeB64(f.Reader.PhoneInboxPublicKey, 65)
	pins := inboxenv.Pins{InstallationID: f.Reader.InstallationID, PhoneInboxPublicKey: pubKey}
	phone := lookup(t, f.Reader.Paired)
	registered := map[string]inboxenv.Browser{}
	for _, b := range f.Server.Registered {
		key, _ := specenc.DecodeB64(b.SigningPublicKey, 65)
		registered[b.BrowserKey] = inboxenv.Browser{DeviceID: b.DeviceID, SigningPublicKey: key}
	}
	if len(f.Cases) < 55 {
		t.Fatalf("%d cases", len(f.Cases))
	}
	codes, steps, serverCaught, serverMissed := map[string]int{}, map[int]int{}, 0, 0
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			item := unhex(t, c.ItemHex)
			// The phone: steps 1 to 6 here, step 7 in internal/proposal.
			opened, err := inboxenv.Open(item, pins, phone, inboxKey)
			if err == nil {
				_, err = proposal.Decode(opened.Proposal)
			}
			if c.Expect.OK {
				if err != nil {
					t.Fatalf("the phone rejects a valid item: %v", err)
				}
				h := c.Expect.Header
				if opened.Header.ItemID != h.ItemID || opened.Header.BrowserDeviceID != h.BrowserDeviceID ||
					opened.Header.CreatedAtMs != h.CreatedAtMs || string(opened.Proposal) != c.Expect.Proposal {
					t.Errorf("opened %+v, %q", opened.Header, opened.Proposal)
				}
			} else {
				codes[c.Expect.Code]++
				steps[c.Expect.Step]++
				if got := specenc.CodeOf(err); got != c.Expect.Code {
					t.Fatalf("phone code %q (%v), want %q", got, err, c.Expect.Code)
				}
			}
			// The server: steps 1 to 5 with the token of the browser that posts.
			_, err = inboxenv.VerifyForStore(item, pins, inboxenv.SingleBrowser(registered[c.PostedBy]))
			if c.Server.Catches {
				serverCaught++
				if got := specenc.CodeOf(err); got != c.Server.Code {
					t.Fatalf("server code %q (%v), want %q", got, err, c.Server.Code)
				}
			} else {
				serverMissed++
				if err != nil {
					t.Fatalf("the server rejects an item it must accept: %v", err)
				}
			}
		})
	}
	// Every code of the validation order is reached, and both sides of the server flag.
	for _, code := range []string{
		inboxenv.CodeItemMalformed, inboxenv.CodeHeaderMalformed, inboxenv.CodeHeaderNotCanonical, inboxenv.CodeHeaderUnsupported,
		inboxenv.CodeWrongInstallation, inboxenv.CodeWrongPhoneKey, inboxenv.CodeUnknownBrowser, inboxenv.CodeSignatureInvalid,
		inboxenv.CodeContentOpenFailed, proposal.Code(proposal.ReasonMalformed), proposal.Code(proposal.ReasonUnsupported),
	} {
		if codes[code] == 0 {
			t.Errorf("no case for %s", code)
		}
	}
	for step := 1; step <= 7; step++ {
		if steps[step] == 0 {
			t.Errorf("no case for step %d", step)
		}
	}
	if serverCaught < 30 || serverMissed < 10 {
		t.Errorf("server flag: %d caught, %d not", serverCaught, serverMissed)
	}
}

// The valid cases publish every intermediate value: the header, the HPKE values and the signed
// bytes. The reference must reproduce the HPKE values, which cross-checks them against RFC 9180.
func TestInboxVectorIntermediates(t *testing.T) {
	var f struct {
		Cases []struct {
			Name          string `json:"name"`
			ItemHex       string `json:"item_hex"`
			Intermediates *struct {
				Ephemeral  string `json:"ephemeral_private_scalar_hex"`
				HeaderText string `json:"header_text"`
				Info       string `json:"hpke_info_hex"`
				AAD        string `json:"hpke_aad_hex"`
				Plaintext  string `json:"hpke_plaintext_hex"`
				Enc        string `json:"hpke_enc_hex"`
				DH         string `json:"hpke_dh_hex"`
				Shared     string `json:"hpke_shared_secret_hex"`
				Key        string `json:"hpke_key_hex"`
				BaseNonce  string `json:"hpke_base_nonce_hex"`
				Ciphertext string `json:"ciphertext_hex"`
				Signed     string `json:"signed_bytes_hex"`
				Signature  string `json:"signature_hex"`
			} `json:"intermediates"`
		} `json:"cases"`
		Outbox []struct {
			Name           string `json:"name"`
			ItemID         string `json:"item_id"`
			InstallationID string `json:"installation_id"`
			Browser        string `json:"browser"`
			SkRHex         string `json:"skR_hex"`
			PkRHex         string `json:"pkR_hex"`
			SkEHex         string `json:"skE_hex"`
			EncHex         string `json:"enc_hex"`
			DHHex          string `json:"dh_hex"`
			InfoHex        string `json:"info_hex"`
			AADHex         string `json:"aad_hex"`
			SharedHex      string `json:"shared_secret_hex"`
			KeyHex         string `json:"key_hex"`
			BaseNonceHex   string `json:"base_nonce_hex"`
			PlaintextHex   string `json:"plaintext_hex"`
			CipherHex      string `json:"ciphertext_hex"`
		} `json:"outbox_cases"`
	}
	loadVector(t, "inbox-v1.json", &f)
	var keys keysFile
	loadVector(t, "keys.json", &keys)
	seen := 0
	for _, c := range f.Cases {
		m := c.Intermediates
		if m == nil {
			continue
		}
		seen++
		pk, _ := ecdh.P256().NewPrivateKey(unhex(t, keys.Phone.Inbox.PrivateScalarHex))
		res, err := fixedseal.Wrap(unhex(t, m.Ephemeral), pk.PublicKey().Bytes(), unhex(t, m.Info), unhex(t, m.AAD), unhex(t, m.Plaintext))
		if err != nil {
			t.Fatal(err)
		}
		for name, pair := range map[string][2]string{
			"enc": {hex.EncodeToString(res.PkE), m.Enc}, "dh": {hex.EncodeToString(res.DH), m.DH},
			"shared secret": {hex.EncodeToString(res.SharedSecret), m.Shared}, "key": {hex.EncodeToString(res.Key), m.Key},
			"base nonce": {hex.EncodeToString(res.BaseNonce), m.BaseNonce}, "ciphertext": {hex.EncodeToString(res.Ciphertext), m.Ciphertext},
		} {
			if pair[0] != pair[1] {
				t.Errorf("%s: %s differs", c.Name, name)
			}
		}
		item := unhex(t, c.ItemHex)
		if string(inboxenv.SignedBytes(item)) != string(unhex(t, m.Signed)) || hex.EncodeToString(item[len(item)-64:]) != m.Signature {
			t.Errorf("%s: signed bytes or signature differ", c.Name)
		}
		if string(inboxenv.ItemAAD([]byte(m.HeaderText))) != string(unhex(t, m.AAD)) {
			t.Errorf("%s: the AAD is not LNWEB-INBOX-AAD-v1 || H || header", c.Name)
		}
	}
	if seen != 2 {
		t.Errorf("%d cases with intermediates, want 2", seen)
	}
	if len(f.Outbox) != 2 {
		t.Fatalf("%d outbox cases, want 2", len(f.Outbox))
	}
	for _, o := range f.Outbox {
		aad, ok := inboxenv.OutboxAAD(o.ItemID, o.InstallationID)
		if !ok || hex.EncodeToString(aad) != o.AADHex || string(unhex(t, o.InfoHex)) != inboxenv.DomainOutboxInfo {
			t.Errorf("%s: AAD or info", o.Name)
		}
		recipient := keys.Browsers[o.Browser].Recipient.PrivateScalarHex
		if recipient != o.SkRHex {
			t.Errorf("%s: recipient key is not browser %s's", o.Name, o.Browser)
		}
		res, err := fixedseal.Wrap(unhex(t, o.SkEHex), unhex(t, o.PkRHex), unhex(t, o.InfoHex), aad, unhex(t, o.PlaintextHex))
		if err != nil || hex.EncodeToString(res.Ciphertext) != o.CipherHex || hex.EncodeToString(res.PkE) != o.EncHex ||
			hex.EncodeToString(res.SharedSecret) != o.SharedHex || hex.EncodeToString(res.Key) != o.KeyHex || hex.EncodeToString(res.BaseNonce) != o.BaseNonceHex {
			t.Errorf("%s: HPKE values differ: %v", o.Name, err)
		}
		// The browser opens its own copy with crypto/hpke and gets a valid proposal back.
		recipientKey, err := ecdh.P256().NewPrivateKey(unhex(t, recipient))
		if err != nil {
			t.Fatal(err)
		}
		priv, err := hpke.NewDHKEMPrivateKey(recipientKey)
		if err != nil {
			t.Fatal(err)
		}
		opener, err := hpke.NewRecipient(unhex(t, o.EncHex), priv, hpke.HKDFSHA256(), hpke.AES256GCM(), unhex(t, o.InfoHex))
		if err != nil {
			t.Fatal(err)
		}
		plain, err := opener.Open(aad, unhex(t, o.CipherHex))
		if err != nil || hex.EncodeToString(plain) != o.PlaintextHex {
			t.Errorf("%s: crypto/hpke does not open the local copy: %v", o.Name, err)
		}
		if _, err := proposal.Decode(plain); err != nil {
			t.Errorf("%s: the sealed proposal is invalid: %v", o.Name, err)
		}
	}
}
