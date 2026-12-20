package webtest

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// bulkCategoryTargets returns the expenses of mirror-1.1.json that "Set category: Groceries" can
// change: unsplit, on an open account, and not already Groceries.
func bulkCategoryTargets(t *testing.T) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(repoRoot(t), "spec", "vectors", "mirror-1.1.json")) //nolint:gosec // fixed path
	if err != nil {
		t.Fatal(err)
	}
	var vector struct {
		Content struct {
			Tables struct {
				Transactions []struct {
					ID         string  `json:"id"`
					Type       string  `json:"type"`
					AccountID  string  `json:"account_id"`
					CategoryID *string `json:"category_id"`
				} `json:"transactions"`
				Legs []struct {
					TransactionID string `json:"transaction_id"`
				} `json:"transaction_split_legs"`
				Accounts []struct {
					ID       string `json:"id"`
					Archived int    `json:"is_archived"`
				} `json:"user_accounts"`
			} `json:"tables"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &vector); err != nil {
		t.Fatal(err)
	}
	split := map[string]bool{}
	for _, leg := range vector.Content.Tables.Legs {
		split[leg.TransactionID] = true
	}
	archived := map[string]bool{}
	for _, account := range vector.Content.Tables.Accounts {
		archived[account.ID] = account.Archived == 1
	}
	var ids []string
	for _, tx := range vector.Content.Tables.Transactions {
		if tx.Type == "expense" && !split[tx.ID] && !archived[tx.AccountID] && (tx.CategoryID == nil || *tx.CategoryID != groceriesID) {
			ids = append(ids, tx.ID)
		}
	}

	return ids
}

// TestBulkSetCategory ticks 40 rows and files them under one category from the selection bar, in Chrome on an
// installation of its own: 40 records reach sent, one item per row, within the test's time (trap 8).
func TestBulkSetCategory(t *testing.T) {
	s, run := newInboxSession(t)
	version, _, err := s.phone.PublishInbox(t.Context(), mirrorContent(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.openTab(t, "transactions")
	run.waitFor(t, `document.querySelector("input.tx-select") !== null`)

	candidates, err := json.Marshal(bulkCategoryTargets(t))
	if err != nil {
		t.Fatal(err)
	}
	// The first 40 candidates the list shows.
	picked := run.evalString(t, `(() => { const want = new Set(`+string(candidates)+`); const ids = [...document.querySelectorAll("input.tx-select")]
		.map((box) => box.dataset.transactionId).filter((id) => want.has(id)).slice(0, 40);
		for (const id of ids) { document.querySelector('input.tx-select[data-transaction-id="' + id + '"]').click(); }
		return ids.join(","); })()`)
	ids := strings.Split(picked, ",")
	if len(ids) != 40 {
		t.Fatalf("the list shows %d rows to recategorize, want 40", len(ids))
	}
	run.waitFor(t, `document.getElementById("selection-count")?.textContent === "40 selected"`)
	run.js(t, `document.querySelector('#selection-bar [data-bulk="editCategory"]').click()`)
	run.waitDialog(t, "quick-entry")
	run.waitFor(t, `document.getElementById("quick-entry").dataset.mode === "bulk"`)
	// The category word opens by itself once the rows are read.
	run.waitFor(t, `document.getElementById("qe-word-input") !== null`)
	run.pickWord(t, "category", groceriesID)
	run.waitFor(t, `document.getElementById("qe-send")?.textContent === "Send 40 changes"`)

	start := time.Now()
	run.sendQuick(t)
	run.waitFor(t, `document.getElementById("quick-entry") === null`)
	run.waitFor(t, `document.getElementById("toast")?.textContent.includes("40 sent to your iPhone.")`)
	run.waitFor(t, `document.getElementById("selection-bar") === null`)
	sent := 0
	deadline := time.Now().Add(30 * time.Second)
	for {
		sent = 0
		for _, state := range run.outboxStates(t) {
			if state == "sent" {
				sent++
			}
		}
		if sent == 40 || time.Now().After(deadline) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Logf("40 changes sent in %v", time.Since(start).Round(time.Millisecond))
	if sent != 40 {
		t.Fatalf("%d records reached sent, want 40: %v", sent, run.outboxStates(t))
	}
	items, err := s.phone.Inbox(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{}
	for _, id := range ids {
		want[id] = true
	}
	for _, item := range items {
		u := item.Change.Update
		if u == nil || !want[u.TransactionID] || u.Changes.Money == nil || *u.Changes.Money.CategoryID != groceriesID {
			t.Errorf("item %s is %+v", item.ItemID, item.Change)
		}
		delete(want, u.TransactionID)
	}
	if len(want) != 0 {
		t.Errorf("no item for %s", strings.Join(mapKeys(want), ", "))
	}
}

func mapKeys(m map[string]bool) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}

	return keys
}

// bulkMixedTargets returns ids of mirror-1.1.json for a mixed selection: four expenses a category
// change applies to, one already filed under Groceries, one split expense and one income (the income may be
// beyond the first page of the list).
func bulkMixedTargets(t *testing.T) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(repoRoot(t), "spec", "vectors", "mirror-1.1.json")) //nolint:gosec // fixed path
	if err != nil {
		t.Fatal(err)
	}
	var vector struct {
		Content struct {
			Tables struct {
				Transactions []struct {
					ID         string  `json:"id"`
					Type       string  `json:"type"`
					AccountID  string  `json:"account_id"`
					CategoryID *string `json:"category_id"`
				} `json:"transactions"`
				Legs []struct {
					TransactionID string `json:"transaction_id"`
				} `json:"transaction_split_legs"`
			} `json:"tables"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &vector); err != nil {
		t.Fatal(err)
	}
	split := map[string]bool{}
	for _, leg := range vector.Content.Tables.Legs {
		split[leg.TransactionID] = true
	}
	var change, same, splitID, income []string
	for _, tx := range vector.Content.Tables.Transactions {
		switch {
		case tx.Type == "income":
			income = append(income, tx.ID)
		case tx.Type == "expense" && split[tx.ID]:
			splitID = append(splitID, tx.ID)
		case tx.Type == "expense" && tx.CategoryID != nil && *tx.CategoryID == groceriesID:
			same = append(same, tx.ID)
		case tx.Type == "expense":
			change = append(change, tx.ID)
		}
	}
	if len(change) < 4 || len(same) < 1 || len(splitID) < 1 || len(income) < 1 {
		t.Fatalf("the vector has too few rows for a mixed selection: %d %d %d %d", len(change), len(same), len(splitID), len(income))
	}

	return append(append(append(change[:4:4], same[0]), splitID[0]), income[0])
}

// TestBulkScreenshots takes the screenshots of the selection bar, the bulk palette with its preview and the
// bar after a send, when LNWEB_SCREENSHOTS names a directory.
func TestBulkScreenshots(t *testing.T) {
	if os.Getenv("LNWEB_SCREENSHOTS") == "" {
		t.Skip("LNWEB_SCREENSHOTS is not set")
	}
	s, run := newInboxSession(t)
	version, _, err := s.phone.PublishInbox(t.Context(), mirrorContent(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.openTab(t, "transactions")
	run.waitFor(t, `document.querySelector("input.tx-select") !== null`)
	// Show every row, so the whole mixed selection is on the page.
	run.viewport(t, 1280, 1000)
	ids, err := json.Marshal(bulkMixedTargets(t))
	if err != nil {
		t.Fatal(err)
	}
	ticked := run.evalString(t, `(() => { let n = 0; for (const id of `+string(ids)+`) { const box = document.querySelector('input.tx-select[data-transaction-id="' + id + '"]'); if (box) { box.click(); n++; } } return String(n); })()`)
	if ticked != "6" && ticked != "7" {
		t.Fatalf("only %s of the 7 rows of the mixed selection are on the first page", ticked)
	}
	run.waitFor(t, `document.getElementById("selection-count")?.textContent === "`+ticked+` selected"`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshotView(t, "bulk-bar", scheme)
	}
	run.js(t, `document.querySelector('#selection-bar [data-bulk="editCategory"]').click()`)
	run.waitDialog(t, "quick-entry")
	run.waitFor(t, `document.getElementById("qe-word-input") !== null`)
	run.pickWord(t, "category", groceriesID)
	run.waitFor(t, `/^Send [0-9]+ changes?$/.test(document.getElementById("qe-send")?.textContent || "")`)
	run.waitFor(t, `document.querySelector("#qe-bulk-preview .bk-line.skip") !== null`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshotView(t, "bulk-preview", scheme)
	}
	run.sendQuick(t)
	run.waitFor(t, `document.getElementById("quick-entry") === null`)
	run.waitFor(t, `document.getElementById("selection-result") !== null`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshotView(t, "bulk-after", scheme)
	}
	t.Logf("bulk screenshots done for %s rows", ticked)
}
