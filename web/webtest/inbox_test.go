package webtest

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/chrometest"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
)

const groceriesID = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9"

// inboxSession is an installation of its own, paired with a fresh Chrome: the inbox tests make
// many requests from the loopback address in a short time, and the shared session's rate limiter
// (120 a minute per source) must stay free for the view tests.
type inboxSession struct {
	phone    *phonesim.Phone
	requests *requestLog
	dataDir  string // the lnweb data directory, for checks of what the server stored
}

func newInboxSession(t *testing.T) (*inboxSession, *appRun) {
	t.Helper()
	if chrometest.Find() == "" {
		t.Skip("no Chrome found")
	}
	requests := &requestLog{}
	proxyPort, server := startAppServerInfo(t, repoRoot(t), requests)
	phone := newPhone(t, server.port)
	claimQR := `{"origin":"http://localhost:` + proxyPort + `","protocol":"ln-web-claim","setup_token":"` + server.setupToken + `","v":1}`
	if err := phone.Claim(t.Context(), claimQR); err != nil {
		t.Fatal(err)
	}
	run := openBrowserAt(t, proxyPort, requests)
	if _, err := chrometest.VirtualAuthenticator(run.ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := phone.CompletePairing(t.Context(), run.startPairing(t)); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("waiting") !== null`)

	return &inboxSession{phone: phone, requests: requests, dataDir: server.dataDir}, run
}

// openEntryForm publishes a 1.2 snapshot that accepts entries, opens the transactions view and the
// form.
func openEntryForm(t *testing.T, s *inboxSession, run *appRun) {
	t.Helper()
	version, _, err := s.phone.PublishInbox(t.Context(), mirrorContent(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.openTab(t, "transactions")
	run.openQuick(t)
}

// newRecord waits until the outbox holds one record that was not in before, in state, and returns
// its item ID.
func (r *appRun) newRecord(t *testing.T, before map[string]string, state string) string {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		for id, now := range r.outboxStates(t) {
			if _, old := before[id]; !old && now == state {
				return id
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("no new %s record; the outbox holds %v", state, r.outboxStates(t))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// addExpense fills the open palette with an expense and adds it; it returns the new record's ID once
// the record reaches state.
func (r *appRun) addExpense(t *testing.T, payee, amount, state string) string {
	t.Helper()
	before := r.outboxStates(t)
	r.js(t, `document.getElementById("qe-type-expense").click()`)
	r.newPayee(t, payee)
	r.pickWord(t, "category", groceriesID)
	r.setInput(t, "qe-amount", amount)
	r.sendQuick(t)

	return r.newRecord(t, before, state)
}

// waitState waits until the Waiting panel shows the entry in state; it leaves the panel as it found it.
func (r *appRun) waitState(t *testing.T, itemID, state string) {
	t.Helper()
	wasOpen := r.evalString(t, `String(document.getElementById("waiting-panel")?.open === true)`) == "true"
	r.openWaiting(t)
	r.waitFor(t, `document.querySelector('#waiting-section [data-item-id="`+itemID+`"]')?.dataset.state === "`+state+`"`)
	if !wasOpen {
		r.closeWaiting(t)
	}
}

// pressAction presses one of an entry's buttons in the Waiting panel, opening it first.
func (r *appRun) pressAction(t *testing.T, itemID, action string) {
	t.Helper()
	r.openWaiting(t)
	selector := `#waiting-section [data-item-id="` + itemID + `"] button[data-action="` + action + `"]`
	r.waitFor(t, `document.querySelector('`+selector+`') !== null`)
	r.js(t, `document.querySelector('`+selector+`').click()`)
}

func waitingOnServer(t *testing.T, phone *phonesim.Phone) map[string]bool {
	t.Helper()
	items, err := phone.Inbox(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for _, item := range items {
		ids[item.ItemID] = true
	}

	return ids
}

func ackAll(t *testing.T, phone *phonesim.Phone) {
	t.Helper()
	for id := range waitingOnServer(t, phone) {
		if err := phone.Ack(t.Context(), id); err != nil {
			t.Fatal(err)
		}
	}
}

// TestWaitingEntriesGetTheirResults adds three entries; the phone applies one, declines one and
// refuses one. The applied entry leaves the section and its row is in the list, the other two show
// their states, and no anchor mismatch shows.
func TestWaitingEntriesGetTheirResults(t *testing.T) {
	s, run := newInboxSession(t)
	openEntryForm(t, s, run)
	suffix := fmt.Sprint(time.Now().UnixNano())
	applied := run.addExpense(t, "Applied "+suffix, "3,10", "sent")
	declined := run.addExpense(t, "Declined "+suffix, "4,20", "sent")
	invalid := run.addExpense(t, "Invalid "+suffix, "5,30", "sent")
	run.addExpense(t, "Still waiting "+suffix, "6,40", "sent")
	run.waitFor(t, `document.getElementById("sync-waiting") !== null`)

	start := time.Now()
	version, _, err := s.phone.Decide(t.Context(), mirrorContent(t, 0), []phonesim.Result{
		{ItemID: applied, Outcome: phonesim.OutcomeApplied},
		{ItemID: declined, Outcome: phonesim.OutcomeDeclined},
		{ItemID: invalid, Outcome: phonesim.OutcomeInvalid, Reason: "category_unavailable"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ackAll(t, s.phone)
	run.waitForVersion(t, version, 30*time.Second)
	run.waitState(t, declined, "declined")
	run.waitState(t, invalid, "invalid")
	run.waitEntryGone(t, applied)
	// The panel as a person sees it: the palette closed, the entries under the chip.
	run.js(t, `document.getElementById("qe-close")?.click()`)
	run.waitFor(t, `document.getElementById("quick-entry") === null`)
	run.closeWaiting(t)
	run.viewport(t, 1280, 900)
	run.waitFor(t, `document.getElementById("toast") === null`)
	run.openWaiting(t)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshotView(t, "waiting-panel", scheme)
	}
	t.Logf("results shown %v after the phone published them", time.Since(start).Round(time.Millisecond))
	if states := run.outboxStates(t); states[applied] != "" {
		t.Errorf("the applied record is still in the outbox: %v", states[applied])
	}
	run.openWaiting(t)
	reason := run.evalString(t, `document.querySelector('#waiting-section [data-item-id="`+invalid+`"] .waiting-reason').textContent`)
	if !strings.Contains(reason, "category") {
		t.Errorf("the invalid entry says %q", reason)
	}
	run.closeWaiting(t)
	run.setInput(t, "transactions-search", "Applied "+suffix)
	run.waitFor(t, `[...document.querySelectorAll("#transactions-table tr.tx-row")].some((row) => row.textContent.includes("Applied `+suffix+`"))`)
	run.waitFor(t, `document.getElementById("transactions-not-waiting") !== null`)
	run.setInput(t, "transactions-search", "")
	run.showTab(t, "accounts", "accounts-summary")
	if run.present(t, "mismatch-accounts") {
		t.Error("an anchor mismatch shows after the applied entry")
	}
	run.click(t, "tab-transactions")
	for _, id := range []string{declined, invalid} {
		run.pressAction(t, id, "dismiss")
		run.waitEntryGone(t, id)
	}
}

// TestWaitingEntryActions covers Edit, Withdraw, Edit and send again, a failed entry, the
// inbox_full line, and that no request carries the text of an entry.
func TestWaitingEntryActions(t *testing.T) {
	s, run := newInboxSession(t)
	openEntryForm(t, s, run)
	suffix := fmt.Sprint(time.Now().UnixNano())
	payees := []string{}
	add := func(name, amount, state string) string {
		payee := name + " " + suffix
		payees = append(payees, payee)

		return run.addExpense(t, payee, amount, state)
	}

	t.Run("edit withdraws and sends a corrected entry with a new item ID", func(t *testing.T) {
		first := add("Edit me", "7,00", "sent")
		run.pressAction(t, first, "edit")
		run.waitDialog(t, "quick-entry")
		run.waitFor(t, `document.getElementById("qe-amount")?.value === "7.00"`)
		before := run.outboxStates(t)
		run.setInput(t, "qe-amount", "7,50")
		run.sendQuick(t)
		second := run.newRecord(t, before, "sent")
		run.waitEntryGone(t, first)
		waiting := waitingOnServer(t, s.phone)
		if waiting[first] || !waiting[second] {
			t.Errorf("the server holds %v; want %s withdrawn and %s waiting", waiting, first, second)
		}
		run.openQuick(t)
	})

	t.Run("withdrawing before the phone fetches leaves nothing for it", func(t *testing.T) {
		id := add("Withdraw me", "1,00", "sent")
		run.pressAction(t, id, "withdraw")
		run.waitState(t, id, "withdrawn")
		run.waitFor(t, `document.getElementById("waiting-notice") !== null`)
		if waitingOnServer(t, s.phone)[id] {
			t.Error("the withdrawn item is still on the server")
		}
		run.pressAction(t, id, "dismiss")
	})

	t.Run("edit and send again sends a new item ID", func(t *testing.T) {
		id := add("Decline me", "2,00", "sent")
		version, _, err := s.phone.Decide(t.Context(), mirrorContent(t, 0), []phonesim.Result{{ItemID: id, Outcome: phonesim.OutcomeDeclined}})
		if err != nil {
			t.Fatal(err)
		}
		ackAll(t, s.phone)
		run.waitForVersion(t, version, 30*time.Second)
		run.waitState(t, id, "declined")
		run.pressAction(t, id, "editAgain")
		run.waitDialog(t, "quick-entry")
		run.waitFor(t, `document.getElementById("qe-amount")?.value === "2.00"`)
		before := run.outboxStates(t)
		run.sendQuick(t)
		again := run.newRecord(t, before, "sent")
		if again == id {
			t.Fatal("the entry was sent again under the same item ID")
		}
		run.waitEntryGone(t, id)
		run.openQuick(t)
	})

	t.Run("a failed entry and the inbox_full line show their text", func(t *testing.T) {
		answer := func(status int, body string) func(w http.ResponseWriter, r *http.Request) bool {
			return func(w http.ResponseWriter, r *http.Request) bool {
				if r.Method != http.MethodPost || r.URL.Path != "/v1/inbox" {
					return false
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				_, _ = w.Write([]byte(body))

				return true
			}
		}
		s.requests.setIntercept(answer(http.StatusUnprocessableEntity, `{"error":"invalid_item","reason":"signature.invalid"}`))
		failed := add("Failed", "3,00", "failed")
		run.waitState(t, failed, "failed")
		run.openWaiting(t)
		text := run.evalString(t, `document.querySelector('#waiting-section [data-item-id="`+failed+`"] .waiting-reason').textContent`)
		if !strings.Contains(text, "invalid_item") {
			t.Errorf("the failed entry says %q", text)
		}

		s.requests.setIntercept(answer(http.StatusConflict, `{"error":"inbox_full"}`))
		full := add("Full", "4,00", "queued")
		run.openWaiting(t)
		run.waitFor(t, `document.getElementById("waiting-full") !== null`)
		s.requests.setIntercept(nil)
		// The next snapshot sends it.
		version, _, err := s.phone.PublishInbox(t.Context(), mirrorContent(t, 0))
		if err != nil {
			t.Fatal(err)
		}
		run.waitForVersion(t, version, 10*time.Second)
		run.waitState(t, full, "sent")
		run.waitFor(t, `document.getElementById("waiting-full") === null`)
		run.pressAction(t, failed, "dismiss")
	})

	ackAll(t, s.phone)
	for _, payee := range payees {
		if found := s.requests.sawText(payee); len(found) > 0 {
			t.Errorf("a request carried %q: %v", payee, found)
		}
	}
	if !slices.ContainsFunc(payees, func(p string) bool { return strings.HasPrefix(p, "Edit me") }) {
		t.Error("the subtests did not run")
	}
}
