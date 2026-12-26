package webtest

import (
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/ierdnaikme/ledgernode-website/internal/chrometest"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
)

// Helpers shared by the setup, pairing and sync tests: a phone simulator that talks to lnweb
// directly (not through the logging proxy, which records only the browser), IndexedDB reports and
// clicks.

// directTransport sends every request to lnweb's own port, whatever host the phone pinned. The
// phone pins the browser's origin (the proxy), as the real app pins the website's origin.
type directTransport struct{ port string }

func (d directTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	clone := request.Clone(request.Context())
	clone.URL.Host = "127.0.0.1:" + d.port
	clone.Host = clone.URL.Host

	return http.DefaultTransport.RoundTrip(clone)
}

func newPhone(t *testing.T, lnwebPort string) *phonesim.Phone {
	t.Helper()
	phone, err := phonesim.New(phonesim.WithHTTPClient(directClient(lnwebPort)))
	if err != nil {
		t.Fatal(err)
	}

	return phone
}

// deviceRecordScript reads IndexedDB's device record and reports its member names, its stage, the
// byte lengths of its binary members and how many records each store holds.
const deviceRecordScript = `(async () => {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("ln-web", 2);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const read = (store, op) => new Promise((resolve, reject) => {
    const request = op(db.transaction(store, "readonly").objectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const stores = Array.from(db.objectStoreNames).sort();
  const counts = {};
  for (const store of stores) counts[store] = await read(store, (s) => s.count());
  const record = stores.includes("device") ? await read("device", (s) => s.get("self")) : undefined;
  db.close();
  if (record === undefined) return JSON.stringify({ stores, counts });
  const lengths = {};
  const strings = {};
  for (const [name, value] of Object.entries(record)) {
    if (value instanceof Uint8Array) lengths[name] = value.length;
    else if (typeof value === "string") strings[name] = value;
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) lengths[name + "." + k] = v.length;
  }
  return JSON.stringify({ stores, counts, members: Object.keys(record).sort(), stage: record.stage, strings, lengths });
})()`

type deviceRecordReport struct {
	Stores  []string          `json:"stores"`
	Counts  map[string]int    `json:"counts"`
	Members []string          `json:"members"`
	Stage   string            `json:"stage"`
	Strings map[string]string `json:"strings"`
	Lengths map[string]int    `json:"lengths"`
}

func (r *appRun) deviceRecord(t *testing.T) deviceRecordReport {
	t.Helper()
	raw, err := chromedp.Run(r.ctx, chromedp.Evaluate[string](deviceRecordScript, chromedp.EvalAwaitPromise))
	if err != nil {
		t.Fatalf("read IndexedDB: %v", err)
	}
	var report deviceRecordReport
	if err := json.Unmarshal([]byte(raw), &report); err != nil {
		t.Fatalf("bad IndexedDB report %q: %v", raw, err)
	}

	return report
}

func (r *appRun) click(t *testing.T, id string) {
	t.Helper()
	for attempt := 1; ; attempt++ {
		err := chromedp.Do(r.ctx, chromedp.Click(chromedp.ID(id)))
		if err == nil {
			return
		}
		// chromedp found the element, then the page replaced it before chromedp asked for its box
		// (seen on #lock-now right after an unlock). No input was sent yet, so a fresh query is safe.
		if attempt < 4 && strings.Contains(err.Error(), "Could not find node with given id") {
			time.Sleep(100 * time.Millisecond)

			continue
		}
		t.Fatalf("click %s: %v", id, err)
	}
}

// value reads a form control's value (the copyable QR texts are textareas).
func (r *appRun) value(t *testing.T, id string) string {
	t.Helper()
	got, err := chromedp.Run(r.ctx, chromedp.Evaluate[string](`document.getElementById(`+jsString(id)+`).value`))
	if err != nil {
		t.Fatalf("read %s: %v", id, err)
	}

	return got
}

func jsString(s string) string {
	data, _ := json.Marshal(s)

	return string(data)
}

// startPairing clicks "Pair with my iPhone" (which enrolls a passkey on a fresh browser) and returns
// the pairing QR text.
func (r *appRun) startPairing(t *testing.T) string {
	t.Helper()
	r.waitFor(t, `document.getElementById("pair-start") !== null`)
	r.click(t, "pair-start")
	r.waitFor(t, `document.getElementById("pairing-qr-text") !== null`)

	return r.value(t, "pairing-qr-text")
}

var fingerprintFormat = regexp.MustCompile(`^[0-9a-f]{4}( [0-9a-f]{4}){3}$`)

// enrolledMembers are the device record's members before pairing (spec/web-pair.md part 3).
var enrolledMembers = []string{
	"credentialId", "label", "prfSalt", "recipientPublicKey", "signingPublicKey", "stage",
	"wrappedRecipientKey", "wrappedSigningKey",
}

// pairedMembers adds the pins and the HPKE-sealed bearer token.
var pairedMembers = func() []string {
	members := append(slices.Clone(enrolledMembers),
		"deviceId", "installationId", "origin", "pairedAtMs", "phoneDeviceId", "phoneInboxPublicKey",
		"phoneSigningPublicKey", "sealedToken")
	slices.Sort(members)

	return members
}()

func TestPairingRefusesAWrongSecret(t *testing.T) {
	root := repoRoot(t)
	requests := &requestLog{}
	proxyPort, server := startAppServerInfo(t, root, requests)
	phone := newPhone(t, server.port)
	claimQR := `{"origin":"http://localhost:` + proxyPort + `","protocol":"ln-web-claim","setup_token":"` + server.setupToken + `","v":1}`
	if err := phone.Claim(t.Context(), claimQR); err != nil {
		t.Fatal(err)
	}

	run := openBrowserAt(t, proxyPort, requests)
	if _, err := chrometest.VirtualAuthenticator(run.ctx, true); err != nil {
		t.Fatal(err)
	}
	pairingQR := run.startPairing(t)
	if report := run.deviceRecord(t); report.Stage != "enrolled" {
		t.Fatalf("before the phone answers the record is %q", report.Stage)
	}
	// The server activates the browser (it cannot check the MAC), but the browser refuses.
	if err := phone.CompletePairing(t.Context(), pairingQR, phonesim.WithWrongSecret()); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("pair-error") !== null`)
	if got := run.text(t, "pair-error"); !strings.Contains(got, "could not be confirmed") {
		t.Errorf("pair-error = %q", got)
	}
	if !requests.saw(http.MethodDelete, "/v1/devices/self") {
		t.Error("the browser did not call DELETE /v1/devices/self")
	}
	report := run.deviceRecord(t)
	if len(report.Members) != 0 {
		t.Errorf("the refusing browser kept a device record: %v", report.Members)
	}
	for store, count := range report.Counts {
		if count != 0 {
			t.Errorf("store %s holds %d records after the refusal", store, count)
		}
	}
	devices, err := phone.Devices(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 1 || devices[0].RevokedAtMS == nil {
		t.Errorf("the server should hold the refused browser as revoked: %+v", devices)
	}

	// The next attempt starts with new keys and pairs.
	again := run.startPairing(t)
	if again == pairingQR {
		t.Error("the second attempt reused the first pairing")
	}
	if err := phone.CompletePairing(t.Context(), again); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("waiting") !== null`)
	run.noProblems(t)
}

func TestPairingWithoutPRFIsUnsupported(t *testing.T) {
	root := repoRoot(t)
	requests := &requestLog{}
	proxyPort, server := startAppServerInfo(t, root, requests)
	phone := newPhone(t, server.port)
	claimQR := `{"origin":"http://localhost:` + proxyPort + `","protocol":"ln-web-claim","setup_token":"` + server.setupToken + `","v":1}`
	if err := phone.Claim(t.Context(), claimQR); err != nil {
		t.Fatal(err)
	}
	run := openBrowserAt(t, proxyPort, requests)
	if _, err := chrometest.VirtualAuthenticator(run.ctx, false); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("pair-start") !== null`)
	run.click(t, "pair-start")
	run.waitFor(t, `document.getElementById("unsupported") !== null`)
	report := run.deviceRecord(t)
	if len(report.Members) != 0 {
		t.Errorf("a browser without PRF stored a device record: %v", report.Members)
	}
	for store, count := range report.Counts {
		if count != 0 {
			t.Errorf("store %s holds %d records", store, count)
		}
	}
	if requests.saw(http.MethodPost, "/v1/pair/start") {
		t.Error("a browser without PRF started a pairing")
	}
	run.noProblems(t)
}
