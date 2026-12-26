package webtest

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"

	"github.com/ierdnaikme/ledgernode-website/internal/chrometest"
)

// The whole first-run path in the production app (M19, M20): open the setup address that lnweb
// printed, let the phone simulator claim from the QR text, enroll a passkey, pair, verify the
// phone's MAC, store the paired state; then reload, unlock and see "This browser". The logging
// proxy shows that neither the setup token nor the pairing secret ever left the page.
func TestSetupClaimPairUnlock(t *testing.T) {
	root := repoRoot(t)
	requests := &requestLog{}
	proxyPort, server := startAppServerInfo(t, root, requests)
	if server.setupToken == "" {
		t.Fatal("lnweb printed no setup address")
	}

	run := openBrowserAtPath(t, proxyPort, "/#setup="+server.setupToken, requests)
	if _, err := chrometest.VirtualAuthenticator(run.ctx, true); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("claim-qr-text") !== null`)
	if hint := run.evalString(t, `document.getElementById("setup-newest")?.textContent ?? ""`); !strings.Contains(hint, "newest setup address") {
		t.Errorf("the setup page's hint under the code reads %q", hint)
	}
	hash, err := chromedp.Run(run.ctx, chromedp.Evaluate[string](`location.hash`))
	if err != nil || hash != "" {
		t.Errorf("the setup fragment is still in the address bar: %q (%v)", hash, err)
	}
	claimQR := run.value(t, "claim-qr-text")
	var claim struct {
		Origin     string `json:"origin"`
		SetupToken string `json:"setup_token"`
	}
	if err := json.Unmarshal([]byte(claimQR), &claim); err != nil {
		t.Fatalf("claim QR text %q: %v", claimQR, err)
	}
	if claim.SetupToken != server.setupToken || claim.Origin != "http://localhost:"+proxyPort {
		t.Errorf("claim QR %q does not carry the printed token and the page's origin", claimQR)
	}

	phone := newPhone(t, server.port)
	if err := phone.Claim(t.Context(), claimQR); err != nil {
		t.Fatal(err)
	}
	// The setup screen polls the status and moves on to pairing by itself.
	pairingQR := run.startPairing(t)
	var pairing struct {
		BrowserDeviceID string `json:"browser_device_id"`
		Origin          string `json:"origin"`
		PairingSecret   string `json:"pairing_secret"`
	}
	if err := json.Unmarshal([]byte(pairingQR), &pairing); err != nil {
		t.Fatalf("pairing QR text %q: %v", pairingQR, err)
	}
	if err := phone.CompletePairing(t.Context(), pairingQR); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("waiting") !== null`)

	report := run.deviceRecord(t)
	if !slices.Equal(report.Members, pairedMembers) {
		t.Errorf("paired record members = %v, want %v", report.Members, pairedMembers)
	}
	state := phone.State()
	for name, want := range map[string]string{
		"stage": "paired", "origin": "http://localhost:" + proxyPort, "installationId": state.InstallationID,
		"deviceId": pairing.BrowserDeviceID, "phoneDeviceId": state.PhoneDeviceID,
	} {
		if got := report.Strings[name]; got != want {
			t.Errorf("record %s = %q, want %q", name, got, want)
		}
	}
	// pkcs8 of a P-256 private key with its public key is 138 bytes; AES-GCM adds a 16-byte tag.
	// The bearer token (43 ASCII bytes) is HPKE-sealed (65-byte enc, 59-byte ciphertext) and never stored in plaintext.
	for name, want := range map[string]int{
		"prfSalt": 32, "recipientPublicKey": 65, "signingPublicKey": 65, "phoneSigningPublicKey": 65,
		"phoneInboxPublicKey": 65, "wrappedRecipientKey.iv": 12, "wrappedRecipientKey.bytes": 154,
		"wrappedSigningKey.iv": 12, "wrappedSigningKey.bytes": 154,
		"sealedToken.enc": 65, "sealedToken.ciphertext": 59,
	} {
		if got := report.Lengths[name]; got != want {
			t.Errorf("%s is %d bytes, want %d", name, got, want)
		}
	}
	if _, hasPlain := report.Strings["token"]; hasPlain {
		t.Error("paired record stored a plaintext bearer token in IndexedDB")
	}
	if report.Counts["mirror"] != 0 {
		t.Errorf("the mirror store holds %d records before any snapshot", report.Counts["mirror"])
	}
	if got := run.text(t, "keys-exportable"); got != "Private keys cannot be exported" {
		t.Errorf("keys-exportable = %q", got)
	}
	recipient, signing := run.text(t, "recipient-fingerprint"), run.text(t, "signing-fingerprint")
	for _, fp := range []string{recipient, signing} {
		if !fingerprintFormat.MatchString(fp) {
			t.Errorf("fingerprint %q is not four groups of four hex digits", fp)
		}
	}
	if run.text(t, "storage-persisted") == "" {
		t.Error("the data panel does not show the storage persistence")
	}
	devices, err := phone.Devices(t.Context())
	if err != nil || len(devices) != 1 || devices[0].DeviceID != pairing.BrowserDeviceID || devices[0].RevokedAtMS != nil {
		t.Errorf("the server's device list is %+v (%v)", devices, err)
	}

	// A reload drops the worker and its keys; the passkey unlocks the same keys again.
	if err := chromedp.Do(run.ctx, chromedp.Reload()); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("unlock") !== null`)
	run.click(t, "unlock")
	run.waitFor(t, `document.getElementById("keys-exportable") !== null`)
	if got := run.text(t, "keys-exportable"); got != "Private keys cannot be exported" {
		t.Errorf("after unlock keys-exportable = %q", got)
	}
	if got := run.text(t, "recipient-fingerprint"); got != recipient {
		t.Errorf("after unlock the recipient fingerprint is %q, want %q", got, recipient)
	}
	if got := run.text(t, "signing-fingerprint"); got != signing {
		t.Errorf("after unlock the signing fingerprint is %q, want %q", got, signing)
	}
	run.click(t, "lock-now")
	run.waitFor(t, `document.getElementById("unlock") !== null && document.getElementById("this-browser") === null`)

	for name, secret := range map[string]string{"setup token": server.setupToken, "pairing secret": pairing.PairingSecret} {
		if leaks := requests.sawText(secret); len(leaks) != 0 {
			t.Errorf("the %s left the page in: %v", name, leaks)
		}
	}
	run.noProblems(t)
}
