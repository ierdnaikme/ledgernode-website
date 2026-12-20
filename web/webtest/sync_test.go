package webtest

import (
	"net/http"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/ierdnaikme/ledgernode-website/internal/chrometest"
)

// The live one-way mirror in the browser (M21): the phone simulator publishes, the page follows
// through the event stream, caches the envelope, refuses an older one, and erases itself when it
// is revoked or the installation is wiped.

func TestSyncFollowsThePhone(t *testing.T) {
	s, run := shared(t)
	// Publish the vector content: the page shows it without a reload.
	version, _, err := s.phone.Publish(t.Context(), mirrorContent(t, 0), 1)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	if got := run.rowCount(t, "transactions"); got != 215 {
		t.Errorf("transactions = %d, want 215", got)
	}
	if got, _ := chromedp.Run(run.ctx, chromedp.Evaluate[string](`document.getElementById("synced-at")?.textContent ?? ""`)); got == "" {
		t.Error("no sync line")
	}

	// One more transaction: the summary follows within 3 seconds, still without a reload.
	next, _, err := s.phone.Publish(t.Context(), mirrorContent(t, 1), 1)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, next, 3*time.Second)
	if got := run.rowCount(t, "transactions"); got != 216 {
		t.Errorf("after the second publish transactions = %d, want 216", got)
	}

	// After a reload the cached envelope opens while the server's answer is held back.
	release := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })
	s.requests.setIntercept(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v1/snapshot" {
			<-release
		}

		return false // then let lnweb answer
	})
	run.reloadAndUnlock(t)
	run.waitForVersion(t, next, 10*time.Second)
	if got := run.rowCount(t, "transactions"); got != 216 {
		t.Errorf("from the cache transactions = %d, want 216", got)
	}
	if !s.requests.saw(http.MethodGet, "/v1/snapshot") {
		t.Error("the page did not ask the server for a newer snapshot")
	}
	releaseOnce.Do(func() { close(release) })
	run.noProblems(t)
}

func TestSyncRefusesAnOlderEnvelope(t *testing.T) {
	s, run := shared(t)
	older, olderEnvelope, err := s.phone.Publish(t.Context(), mirrorContent(t, 0), 1)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, older, 10*time.Second)
	current, _, err := s.phone.Publish(t.Context(), mirrorContent(t, 2), 1)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, current, 10*time.Second)

	// A hostile server answers the next fetch with the older, validly signed envelope.
	s.requests.setIntercept(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v1/snapshot" {
			return false
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("ETag", `"`+strconv.FormatInt(older, 10)+`"`)
		_, _ = w.Write(olderEnvelope)

		return true
	})
	if _, _, err := s.phone.Publish(t.Context(), mirrorContent(t, 3), 1); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("sync-error")?.dataset.code === "version.rollback"`)
	// The data panel sits behind its tab, so read its text without rendering it.
	if got := run.evalString(t, `document.getElementById("snapshot-version").textContent`); got != strconv.FormatInt(current, 10) {
		t.Errorf("after the refusal the page shows version %s, want %d kept", got, current)
	}
	if got := run.rowCount(t, "transactions"); got != 217 {
		t.Errorf("after the refusal transactions = %d, want 217 kept", got)
	}
	run.noProblems(t)
}

func TestRevokeAndWipeErase(t *testing.T) {
	root := repoRoot(t)
	requests := &requestLog{}
	proxyPort, server := startAppServerInfo(t, root, requests)
	phone := newPhone(t, server.port)
	claimQR := `{"origin":"http://localhost:` + proxyPort + `","protocol":"ln-web-claim","setup_token":"` + server.setupToken + `","v":1}`
	if err := phone.Claim(t.Context(), claimQR); err != nil {
		t.Fatal(err)
	}
	pairAndShow := func(t *testing.T) *appRun {
		t.Helper()
		run := openBrowserAt(t, proxyPort, requests)
		if _, err := chrometest.VirtualAuthenticator(run.ctx, true); err != nil {
			t.Fatal(err)
		}
		if err := phone.CompletePairing(t.Context(), run.startPairing(t)); err != nil {
			t.Fatal(err)
		}
		run.waitFor(t, `document.getElementById("waiting") !== null`)
		// A 1.2 snapshot, so the browser can hold outbox entries that erasing must remove.
		version, _, err := phone.PublishInbox(t.Context(), mirrorContent(t, 0))
		if err != nil {
			t.Fatal(err)
		}
		run.waitForVersion(t, version, 10*time.Second)

		return run
	}
	requireErased := func(t *testing.T, run *appRun) {
		t.Helper()
		run.waitFor(t, `document.getElementById("disconnected") !== null`)
		report := run.deviceRecord(t)
		for store, count := range report.Counts {
			if count != 0 {
				t.Errorf("store %s holds %d records after erasing", store, count)
			}
		}
	}

	t.Run("revoke", func(t *testing.T) {
		run := pairAndShow(t)
		// An entry waits in the section; revoking empties it with everything else.
		run.openTab(t, "transactions")
		run.openQuick(t)
		id := run.addExpense(t, "Revoked entry", "1,00", "sent")
		run.waitState(t, id, "sent")
		devices, err := phone.Devices(t.Context())
		if err != nil || len(devices) != 1 {
			t.Fatalf("devices %+v (%v)", devices, err)
		}
		if err := phone.Revoke(t.Context(), devices[0].DeviceID); err != nil {
			t.Fatal(err)
		}
		requireErased(t, run)
		run.noProblems(t)
	})
	t.Run("wipe", func(t *testing.T) {
		run := pairAndShow(t)
		if err := phone.Wipe(t.Context()); err != nil {
			t.Fatal(err)
		}
		requireErased(t, run)
		run.noProblems(t)
	})
}
