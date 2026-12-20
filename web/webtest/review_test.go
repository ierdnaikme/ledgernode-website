package webtest

import (
	"os"
	"slices"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

// reviewRow selects one row of the Needs Review list by reason and transaction.
func reviewRow(reason, transactionID string) string {
	return `document.querySelector('#review-list li[data-row-id="` + reason + `.` + transactionID + `"]')`
}

// reviewDetail selects the detail of one transaction under one reason: beside the list, or in the side
// sheet below 60rem.
func reviewDetail(reason, transactionID string) string {
	return `document.querySelector('#review-detail .review-detail[data-reason="` + reason + `"][data-transaction-id="` + transactionID + `"]')`
}

// pickReview picks one row of the Needs Review list and waits for its detail.
func (r *appRun) pickReview(t *testing.T, reason, transactionID string) {
	t.Helper()
	r.waitFor(t, reviewRow(reason, transactionID)+` !== null`)
	r.js(t, reviewRow(reason, transactionID)+`.click()`)
	r.waitFor(t, reviewDetail(reason, transactionID)+` !== null`)
}

// closeReviewSheet closes the side sheet of Needs review, if one is open, so a real click reaches the page.
func (r *appRun) closeReviewSheet(t *testing.T) {
	t.Helper()
	r.js(t, `document.querySelector('#review-sheet .ld-sheet-head button')?.click()`)
	r.waitFor(t, `document.getElementById("review-sheet") === null`)
}

// TestNeedsReviewAnswers publishes a snapshot with two active review reasons, picks a category for
// the uncategorized row and answers "Not a duplicate" on the other, in Chrome on an installation of
// its own. The phone finds exactly two items: an update of the money group and a review answer.
func TestNeedsReviewAnswers(t *testing.T) {
	s, run := newInboxSession(t)
	base := mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		reason := func(id, name string) map[string]any {
			return map[string]any{
				"transaction_id": id, "reason": name, "status": "active",
				"created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z",
			}
		}
		content["tables"].(map[string]any)["transaction_review_reasons"] = []any{
			reason(editedTxID, "uncategorized"), reason(deletedTxID, "possible_duplicate"),
		}
	})
	version, _, err := s.phone.PublishInbox(t.Context(), base)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.openTab(t, "review")
	run.waitFor(t, `document.getElementById("tab-review").textContent.includes("Needs review (2)")`)
	run.waitFor(t, reviewRow("uncategorized", editedTxID)+` !== null && `+reviewRow("possible_duplicate", deletedTxID)+` !== null`)

	before := run.outboxStates(t)
	// The chips filter the list.
	run.js(t, `document.getElementById("review-chip-possible_duplicate").click()`)
	run.waitFor(t, `document.querySelectorAll('#review-list [role=option]').length === 1 && `+reviewRow("possible_duplicate", deletedTxID)+` !== null`)
	run.js(t, `document.getElementById("review-chip-all").click()`)
	run.waitFor(t, `document.querySelectorAll('#review-list [role=option]').length === 2`)
	pickCategory := func() {
		t.Helper()
		run.js(t, reviewDetail("uncategorized", editedTxID)+`.querySelector('[data-review-word="category"]').click()`)
		option := `document.querySelector('#picker [data-option-id="` + groceriesID + `"]')`
		run.waitFor(t, option+` !== null`)
		run.js(t, option+`.click()`)
	}
	run.pickReview(t, "uncategorized", editedTxID)
	pickCategory()
	run.newRecord(t, before, "sent")
	// RD11: the view moves on to the next unanswered row; the answered row says it waits.
	run.waitFor(t, reviewDetail("possible_duplicate", deletedTxID)+` !== null`)
	run.waitFor(t, `location.hash === "#/review?item=possible_duplicate.`+deletedTxID+`"`)
	run.waitFor(t, reviewRow("uncategorized", editedTxID)+`.querySelector('[data-waiting-row]') !== null`)
	run.waitFor(t, `document.getElementById("tab-review").textContent.includes("Needs review (1)")`)
	// Undo withdraws the answer and brings the answered row back.
	run.waitFor(t, `document.querySelector('#toast button[data-action="undo"]') !== null`)
	run.js(t, `document.querySelector('#toast button[data-action="undo"]').click()`)
	run.waitFor(t, `location.hash === "#/review?item=uncategorized.`+editedTxID+`"`)
	run.waitFor(t, reviewDetail("uncategorized", editedTxID)+`?.querySelector('[data-review-word="category"]') != null`)
	run.waitFor(t, `document.getElementById("tab-review").textContent.includes("Needs review (2)")`)

	// Answer it again for good, then look at it: it shows what waits.
	before = run.outboxStates(t)
	pickCategory()
	updated := run.newRecord(t, before, "sent")
	run.waitFor(t, reviewDetail("possible_duplicate", deletedTxID)+` !== null`)
	run.pickReview(t, "uncategorized", editedTxID)
	run.waitFor(t, `document.querySelector('#review-view [data-marker="`+editedTxID+`"]') !== null`)
	run.waitFor(t, reviewDetail("uncategorized", editedTxID)+`.querySelector('[data-waiting]') !== null`)
	run.waitFor(t, `document.getElementById("tab-review").textContent.includes("Needs review (1)")`)

	before = run.outboxStates(t)
	run.pickReview(t, "possible_duplicate", deletedTxID)
	// The picked transaction is in the address by reason and id only (trap T14).
	if hash := run.evalString(t, `location.hash`); hash != "#/review?item=possible_duplicate."+deletedTxID {
		t.Errorf("the address is %q", hash)
	}
	// The comparison with its likely twin (or the line that says there is none) shows before the answers.
	run.waitFor(t, reviewDetail("possible_duplicate", deletedTxID)+`.querySelector('[data-twins="`+deletedTxID+`"]') !== null`)
	run.js(t, reviewDetail("possible_duplicate", deletedTxID)+`.querySelector('[data-action="dismiss"]').click()`)
	answered := run.newRecord(t, before, "sent")
	run.closeReviewSheet(t)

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
			if u == nil || u.TransactionID != editedTxID || u.Changes.Money == nil || u.Changes.Note != nil || u.Changes.Date != nil {
				t.Fatalf("the update is %+v", item.Change)
			}
			if c := u.Changes.Money.CategoryID; c == nil || *c != groceriesID {
				t.Errorf("the category is %v, want %s", c, groceriesID)
			}
		case answered:
			r := item.Change.Review
			if r == nil || r.TransactionID != deletedTxID || !slices.Equal(r.Dismiss, []string{"possible_duplicate"}) {
				t.Errorf("the review answer is %+v", item.Change)
			}
		default:
			t.Errorf("an unexpected item %s", item.ItemID)
		}
	}
	// D10 / R31: the view fits the page at desktop widths and at 820 and 600 px.
	for _, width := range []int{1440, 1180, 820, 600} {
		if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
			emulation.SetDeviceMetricsOverrideParams{Width: int64(width), Height: 1180, DeviceScaleFactor: 1}); err != nil {
			t.Fatal(err)
		}
		if run.evalString(t, `String(document.documentElement.scrollWidth > window.innerWidth)`) == "true" {
			t.Errorf("the page scrolls horizontally at %d px in Needs review", width)
		}
	}
}

// TestNeedsReviewScreenshots flags four expenses, one per kind of answer, and saves the view, a
// picker and the palette in review mode for a human to compare with the mockup. It runs only when
// LNWEB_SCREENSHOTS names a directory.
func TestNeedsReviewScreenshots(t *testing.T) {
	if os.Getenv("LNWEB_SCREENSHOTS") == "" {
		t.Skip("LNWEB_SCREENSHOTS is not set")
	}
	s, run := newInboxSession(t)
	var ids []string
	base := mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		for _, row := range content["tables"].(map[string]any)["transactions"].([]any) {
			tx := row.(map[string]any)
			if tx["type"] == "expense" && len(ids) < 4 {
				ids = append(ids, tx["id"].(string))
			}
		}
		reasons := []string{"uncategorized", "missing_payee", "low_confidence_date", "possible_duplicate"}
		var rows []any
		for i, id := range ids {
			rows = append(rows, map[string]any{
				"transaction_id": id, "reason": reasons[i], "status": "active",
				"created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z",
			})
		}
		content["tables"].(map[string]any)["transaction_review_reasons"] = rows
		// A twin of the possible duplicate, from the bank with a note, so the comparison has rows to mark.
		txs := content["tables"].(map[string]any)["transactions"].([]any)
		for _, row := range txs {
			if tx := row.(map[string]any); tx["id"] == ids[3] {
				twin := map[string]any{}
				for k, v := range tx {
					twin[k] = v
				}
				twin["id"] = "CCCCCCCC-0000-4000-8000-000000000001"
				twin["source"] = "bank_import"
				twin["note"] = "Card payment"
				content["tables"].(map[string]any)["transactions"] = append(txs, twin)

				break
			}
		}
	})
	version, _, err := s.phone.PublishInbox(t.Context(), base)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.openTab(t, "review")
	run.waitFor(t, `document.querySelectorAll('#review-list [role=option]').length === 4`)
	run.viewport(t, 1280, 1000)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshot(t, "review", scheme)
	}
	run.pickReview(t, "uncategorized", ids[0])
	run.js(t, `document.querySelector('#review-detail [data-review-word="category"]').click()`)
	run.waitFor(t, `document.getElementById("picker") !== null`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshotView(t, "review-picker", scheme)
	}
	run.js(t, `document.querySelector('#picker input').dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true}))`)
	run.waitFor(t, `document.getElementById("picker") === null`)
	run.pickReview(t, "low_confidence_date", ids[2])
	run.js(t, reviewDetail("low_confidence_date", ids[2])+`.querySelector('[data-review-word="date"]').click()`)
	run.waitFor(t, `document.getElementById("picker") !== null`)
	run.screenshotView(t, "review-date-picker", "light")
	run.js(t, `document.querySelector('#picker input').dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true}))`)
	run.pickReview(t, "possible_duplicate", ids[3])
	run.waitFor(t, `document.querySelectorAll('#review-compare tr.diff').length === 2`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshot(t, "review-duplicate", scheme)
	}
	run.pickReview(t, "missing_payee", ids[1])
	run.js(t, reviewDetail("missing_payee", ids[1])+`.querySelector('[data-open]').click()`)
	run.waitDialog(t, "quick-entry")
	run.waitFor(t, `document.activeElement?.id === "qe-word-input"`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshotView(t, "review-open", scheme)
	}
}
