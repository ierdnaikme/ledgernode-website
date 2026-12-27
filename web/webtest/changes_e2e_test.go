package webtest

import (
	"fmt"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
)

// changesBase is mirror-1.1.json with an active missing_payee reason on reviewedID, and, when
// moved is not empty, that transaction's semantic_revision set to the given revision: the phone
// "changed it since". Every Decide in a test publishes over the same base, so earlier results replay.
func changesBase(t *testing.T, reviewedID string, moved map[string]int) []byte {
	t.Helper()

	return mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		tables := content["tables"].(map[string]any)
		tables["transaction_review_reasons"] = []any{map[string]any{
			"transaction_id": reviewedID, "reason": "missing_payee", "status": "active",
			"created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z",
		}}
		for _, row := range tables["transactions"].([]any) {
			tx := row.(map[string]any)
			if revision, ok := moved[tx["id"].(string)]; ok {
				tx["semantic_revision"] = revision
			}
		}
	})
}

// selectTab clicks a tab until it is selected: right after a send the page may still be re-rendering.
func selectTab(t *testing.T, run *appRun, tab, summary string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for run.evalString(t, `document.getElementById("tab-`+tab+`")?.getAttribute("aria-selected") ?? "none"`) != "true" {
		if time.Now().After(deadline) {
			t.Fatalf("tab %s did not open", tab)
		}
		if run.evalString(t, `String(document.getElementById("tab-`+tab+`") !== null)`) == "true" {
			run.click(t, "tab-"+tab)
		}
		time.Sleep(100 * time.Millisecond)
	}
	run.waitFor(t, `document.getElementById("`+summary+`") !== null`)
}

// TestChangesEndToEnd drives the three change kinds through Chrome and phonesim on an installation
// of its own: results applied, a conflict and "Edit again", the hint after a newer revision, a
// withdrawal, and that the proxy log never holds the text of a proposal (M13).
func TestChangesEndToEnd(t *testing.T) {
	s, run := newInboxSession(t)
	suffix := fmt.Sprint(time.Now().UnixNano())
	var targets []string
	for _, id := range bulkCategoryTargets(t) {
		if id != editedTxID && id != deletedTxID {
			targets = append(targets, id)
		}
	}
	reviewedID, waitingID := targets[0], targets[1]
	base := changesBase(t, reviewedID, nil)
	note1, note2, note3 := "e2e one "+suffix, "e2e two "+suffix, "e2e three "+suffix

	publish := func(content []byte) {
		t.Helper()
		version, _, err := s.phone.PublishInbox(t.Context(), content)
		if err != nil {
			t.Fatal(err)
		}
		run.waitForVersion(t, version, 10*time.Second)
	}
	publish(base)
	// A real window: in headless Chrome's own small one a toast lies over the dialog's buttons.
	run.viewport(t, 1280, 900)
	run.openTab(t, "transactions")
	run.waitFor(t, `document.getElementById("entry-open") !== null && !document.getElementById("entry-open").disabled`)

	// The three kinds, sent from the website.
	started := time.Now()
	before := run.outboxStates(t)
	run.openRowAction(t, editedTxID, "edit")
	run.setInput(t, "qe-note", note1)
	run.sendQuick(t)
	updated := run.newRecord(t, before, "sent")

	before = run.outboxStates(t)
	run.openRowAction(t, deletedTxID, "delete")
	run.click(t, "qe-delete-confirm")
	deleted := run.newRecord(t, before, "sent")

	before = run.outboxStates(t)
	selectTab(t, run, "review", "review-heading")
	run.pickReview(t, "missing_payee", reviewedID)
	run.js(t, reviewDetail("missing_payee", reviewedID)+`.querySelector('[data-action="dismiss"]').click()`)
	answered := run.newRecord(t, before, "sent")
	run.closeReviewSheet(t)
	t.Logf("three items sent in %v", time.Since(started).Round(time.Millisecond))
	run.click(t, "tab-transactions")
	run.closeWaiting(t)
	run.waitFor(t, `document.getElementById("toast") === null`)
	run.openWaiting(t)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshotView(t, "waiting-panel-changes", scheme)
	}
	run.closeWaiting(t)

	t.Run("applied results change the rows and empty the waiting section", func(t *testing.T) {
		start := time.Now()
		version, _, err := s.phone.Decide(t.Context(), base, []phonesim.Result{
			{ItemID: updated, Outcome: phonesim.OutcomeApplied},
			{ItemID: deleted, Outcome: phonesim.OutcomeApplied},
			{ItemID: answered, Outcome: phonesim.OutcomeApplied},
		})
		if err != nil {
			t.Fatal(err)
		}
		ackAll(t, s.phone)
		run.waitForVersion(t, version, 30*time.Second)
		run.click(t, "tab-transactions")
		run.waitFor(t, `document.getElementById("waiting-chip") === null`)
		run.waitFor(t, `document.querySelector('#transactions-table tr.tx-row[data-transaction-id="`+deletedTxID+`"]') === null`)
		run.waitFor(t, `document.querySelector('#transactions-table tr.tx-row[data-transaction-id="`+editedTxID+`"] .tx-note')?.textContent === "`+note1+`"`)
		selectTab(t, run, "review", "review-heading")
		run.waitFor(t, `document.getElementById("tab-review").textContent.includes("Needs review (0)")`)
		run.showTab(t, "accounts", "accounts-summary")
		if run.present(t, "mismatch-accounts") {
			t.Error("an anchor mismatch shows after the applied changes")
		}
		run.click(t, "tab-transactions")
		t.Logf("results shown %v after the phone published them", time.Since(start).Round(time.Millisecond))
	})

	t.Run("a conflict is kept, and Edit again is based on the current revision", func(t *testing.T) {
		before := run.outboxStates(t)
		run.openRowAction(t, editedTxID, "edit")
		run.setInput(t, "qe-note", note2)
		run.sendQuick(t)
		conflicted := run.newRecord(t, before, "sent")
		version, _, err := s.phone.Decide(t.Context(), base, []phonesim.Result{{ItemID: conflicted, Outcome: phonesim.OutcomeConflicted}})
		if err != nil {
			t.Fatal(err)
		}
		ackAll(t, s.phone)
		run.waitForVersion(t, version, 30*time.Second)
		run.waitState(t, conflicted, "conflicted")
		run.openWaiting(t)
		badge := run.evalString(t, `document.querySelector('#waiting-section [data-item-id="`+conflicted+`"] .state-badge').textContent`)
		if badge != "Kept as it is on your iPhone" {
			t.Errorf("the conflicted row says %q", badge)
		}

		before = run.outboxStates(t)
		run.pressAction(t, conflicted, "editAgain")
		run.waitDialog(t, "quick-entry")
		run.waitFor(t, `document.activeElement?.id === "qe-amount"`)
		run.setInput(t, "qe-note", note3)
		run.sendQuick(t)
		again := run.newRecord(t, before, "sent")
		if again == conflicted {
			t.Fatal("the change was sent again under the same item ID")
		}
		items, err := s.phone.Inbox(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, item := range items {
			if item.ItemID != again {
				continue
			}
			found = true
			u := item.Change.Update
			// The first update was applied: the row is at revision 1 in the mirror.
			if item.Err != nil || u == nil || u.TransactionID != editedTxID || u.BaseSemanticRevision != 1 {
				t.Errorf("the new item is %+v (%v)", item.Change, item.Err)
			}
		}
		if !found {
			t.Fatal("the phone does not hold the new item")
		}
		run.pressAction(t, again, "withdraw")
		run.waitState(t, again, "withdrawn")
		run.pressAction(t, again, "dismiss")
	})

	t.Run("a newer revision of the row shows the hint, and withdrawing leaves nothing for the phone", func(t *testing.T) {
		before := run.outboxStates(t)
		run.openRowAction(t, waitingID, "edit")
		run.setInput(t, "qe-note", "e2e waiting "+suffix)
		run.sendQuick(t)
		waiting := run.newRecord(t, before, "sent")
		run.openWaiting(t)
		run.waitFor(t, `document.querySelector('#waiting-section [data-item-id="`+waiting+`"]') !== null`)
		if run.evalString(t, `String(document.querySelector('#waiting-section .waiting-moved') !== null)`) == "true" {
			t.Fatal("the hint shows before the phone changed the row")
		}
		publish(changesBase(t, reviewedID, map[string]int{waitingID: 7}))
		run.waitFor(t, `document.querySelector('#waiting-section .waiting-moved') !== null`)

		run.pressAction(t, waiting, "withdraw")
		run.waitState(t, waiting, "withdrawn")
		if waitingOnServer(t, s.phone)[waiting] {
			t.Error("the withdrawn change is still on the server")
		}
		items, err := s.phone.Inbox(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if len(items) != 0 {
			t.Errorf("the phone still finds %d items", len(items))
		}
		run.pressAction(t, waiting, "dismiss")
	})

	t.Run("no proposal text reaches the proxy", func(t *testing.T) {
		for _, secret := range []string{note1, note2, note3, "e2e waiting " + suffix, "transaction.update", "transaction.delete", "transaction.review", "base_semantic_revision", editedTxID + `","`} {
			if found := s.requests.sawText(secret); len(found) > 0 {
				t.Errorf("a request carried %q: %v", secret, found)
			}
		}
	})
}

// TestRevokeEmptiesWaitingChanges revokes a browser that has a waiting change on an installation of
// its own: the outbox and every store are empty afterwards.
func TestRevokeEmptiesWaitingChanges(t *testing.T) {
	s, run := newInboxSession(t)
	version, _, err := s.phone.PublishInbox(t.Context(), mirrorContent(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.openTab(t, "transactions")
	run.waitFor(t, `document.getElementById("entry-open") !== null && !document.getElementById("entry-open").disabled`)
	before := run.outboxStates(t)
	run.openRowAction(t, editedTxID, "edit")
	run.setInput(t, "qe-note", "revoked change")
	run.sendQuick(t)
	id := run.newRecord(t, before, "sent")
	run.waitState(t, id, "sent")
	devices, err := s.phone.Devices(t.Context())
	if err != nil || len(devices) != 1 {
		t.Fatalf("devices %+v (%v)", devices, err)
	}
	if err := s.phone.Revoke(t.Context(), devices[0].DeviceID); err != nil {
		t.Fatal(err)
	}
	run.waitFor(t, `document.getElementById("disconnected") !== null`)
	for store, count := range run.deviceRecord(t).Counts {
		if count != 0 {
			t.Errorf("store %s holds %d records after revoking", store, count)
		}
	}
	if found := s.requests.sawText("revoked change"); len(found) > 0 {
		t.Errorf("a request carried the note: %v", found)
	}
}
