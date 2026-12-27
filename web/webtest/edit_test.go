package webtest

import (
	"fmt"
	"testing"
	"time"
)

// Two plain expenses of mirror-1.1.json (no receipt, split or linked refund, on an open account),
// both at semantic_revision 0.
const (
	editedTxID  = "6A07D9CC-1F57-41B9-9378-1C9769762B6F" // Dining
	deletedTxID = "B4F45E9D-9E1E-4BC8-BB35-E575191F5B73"
	diningID    = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78"
	openingTxID = "82115D8C-DBF4-4ADB-9DD0-4DD21DDFAB80" // an opening balance: the blocked view
)

// openRowAction opens a row of the transactions list in the palette and, for "delete", goes on to its
// delete view. For "edit" it waits until the form has loaded, with the amount focused.
func (r *appRun) openRowAction(t *testing.T, transactionID, action string) {
	t.Helper()
	r.closeWaiting(t)
	row := `document.querySelector('#transactions-table tr.tx-row[data-transaction-id="` + transactionID + `"]')`
	r.waitFor(t, row+` !== null`)
	r.js(t, row+`.click()`)
	r.waitDialog(t, "quick-entry")
	r.waitFor(t, `document.activeElement?.id === "qe-amount"`)
	if action == "delete" {
		r.click(t, "qe-delete")
		r.waitFor(t, `document.getElementById("quick-entry").dataset.mode === "delete"`)
	}
}

// TestEditAndDeleteFromTheList edits one transaction's note and category and deletes another, in
// Chrome on an installation of its own. The phone finds exactly the two changes the browser meant:
// the update carries only the money and note groups, its base is what the mirror showed, and the
// deletion names the other row at the revision the browser saw.
func TestEditAndDeleteFromTheList(t *testing.T) {
	s, run := newInboxSession(t)
	version, _, err := s.phone.PublishInbox(t.Context(), mirrorContent(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	// In headless Chrome's own small window (756 by 413) the toast of the first change lies over the
	// second dialog's Delete button for six seconds, and takes the click.
	run.viewport(t, 1280, 900)
	run.openTab(t, "transactions")
	run.waitFor(t, `document.getElementById("entry-open") !== null`)

	before := run.outboxStates(t)
	run.openRowAction(t, editedTxID, "edit")
	run.setInput(t, "qe-note", "changed from the website")
	run.pickWord(t, "category", groceriesID)
	run.click(t, "qe-changes")
	run.waitFor(t, `document.querySelectorAll("#qe-changes-list li").length === 2`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshot(t, "quick-edit", scheme)
	}
	run.sendQuick(t)
	updated := run.newRecord(t, before, "sent")
	run.waitFor(t, `document.querySelector('[data-marker="`+editedTxID+`"]') !== null`)

	before = run.outboxStates(t)
	run.openRowAction(t, deletedTxID, "delete")
	run.js(t, `window.scrollTo(0, 0)`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshot(t, "quick-delete", scheme)
	}
	run.click(t, "qe-delete-confirm")
	deleted := run.newRecord(t, before, "sent")
	run.waitState(t, deleted, "sent")

	// An opening balance cannot change here: its row opens the blocked view, with Close only.
	opening := `document.querySelector('#transactions-table tr.tx-row[data-transaction-id="` + openingTxID + `"]')`
	for i := 0; i < 8 && run.evalString(t, `String(`+opening+` !== null)`) != "true"; i++ {
		shown := run.evalInt(t, `document.querySelectorAll("#transactions-table tr.tx-row").length`)
		run.click(t, "transactions-show-more")
		run.waitFor(t, fmt.Sprintf(`document.querySelectorAll("#transactions-table tr.tx-row").length > %d`, shown))
	}
	run.js(t, opening+`.click()`)
	run.waitDialog(t, "quick-entry")
	run.waitFor(t, `document.getElementById("quick-entry").dataset.mode === "blocked"`)
	run.js(t, `window.scrollTo(0, 0)`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshot(t, "quick-blocked", scheme)
	}
	run.click(t, "qe-blocked-close")
	run.waitFor(t, `document.getElementById("quick-entry") === null`)

	items, err := s.phone.Inbox(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 {
		t.Fatalf("the server holds %d items, want 2", len(items))
	}
	for _, item := range items {
		if item.Err != nil || item.Change == nil {
			t.Fatalf("item %s did not open: %v", item.ItemID, item.Err)
		}
		switch item.ItemID {
		case updated:
			u := item.Change.Update
			if u == nil || u.TransactionID != editedTxID || u.BaseSemanticRevision != 0 {
				t.Fatalf("the update is %+v", item.Change)
			}
			c, b := u.Changes, u.Base
			if c.Date != nil || c.Account != nil || c.Tags != nil || c.Money == nil || c.Note == nil {
				t.Errorf("the update carries the wrong groups: %+v", c)
			}
			if c.Note.Note == nil || *c.Note.Note != "changed from the website" || b.Note == nil || b.Note.Note != nil {
				t.Errorf("note: base %+v, changes %+v", b.Note, c.Note)
			}
			if c.Money.CategoryID == nil || *c.Money.CategoryID != groceriesID || b.Money.CategoryID == nil || *b.Money.CategoryID != diningID {
				t.Errorf("category: base %+v, changes %+v", b.Money, c.Money)
			}
			if c.Money.AmountMinor != b.Money.AmountMinor || c.Money.Type != b.Money.Type {
				t.Errorf("the money group changed more than the category: base %+v, changes %+v", b.Money, c.Money)
			}
		case deleted:
			d := item.Change.Delete
			if d == nil || d.TransactionID != deletedTxID || d.BaseSemanticRevision != 0 {
				t.Errorf("the deletion is %+v", item.Change)
			}
		default:
			t.Errorf("an unexpected item %s", item.ItemID)
		}
	}
}
