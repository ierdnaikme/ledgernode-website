package webtest

import (
	"bytes"
	"database/sql"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	_ "modernc.org/sqlite" // reads lnweb.db to check what the server stored

	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

// fileBodies counts the file bodies lnweb stores.
func fileBodies(t *testing.T, dataDir string) int {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, store.FileName)+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	var n int
	if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM inbox_files`).Scan(&n); err != nil {
		t.Fatal(err)
	}

	return n
}

// dropFiles hands files to the "Import a file" picker, as a person picking them would.
func (r *appRun) dropFiles(t *testing.T, paths ...string) {
	t.Helper()
	if err := chromedp.Do(r.ctx, chromedp.SetUploadFiles(chromedp.ID("file-input"), paths)); err != nil {
		t.Fatalf("pick files: %v", err)
	}
}

// waitRecords waits until the outbox holds want records in state that were not in before, and
// returns their item IDs.
func (r *appRun) waitRecords(t *testing.T, before map[string]string, state string, want int) []string {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		var ids []string
		for id, now := range r.outboxStates(t) {
			if _, old := before[id]; !old && now == state {
				ids = append(ids, id)
			}
		}
		if len(ids) == want {
			return ids
		}
		if time.Now().After(deadline) {
			t.Fatalf("want %d new %s records; the outbox holds %v", want, state, r.outboxStates(t))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TestDroppedFilesReachThePhone sends a PDF and a CSV file through the "Import a file" picker. The
// phone opens both bodies, imports one and declines the other, and the Waiting rows show both
// results. A third file is withdrawn, which deletes its body on the server too. No request carries
// a file's content, name or key in the clear.
func TestDroppedFilesReachThePhone(t *testing.T) {
	s, run := newInboxSession(t)
	version, _, err := s.phone.PublishInbox(t.Context(), mirrorContent(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.openTab(t, "transactions")
	run.waitFor(t, `document.getElementById("file-import") !== null`)

	dir := t.TempDir()
	pdf := []byte("%PDF-1.7\n% secret-pdf-marker 4711\n%%EOF\n")
	csv := []byte("Date,Amount,Payee\n2026-11-03,-12.50,secret-csv-marker\n")
	write := func(name string, data []byte) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}

		return path
	}
	pdfPath, csvPath := write("statement-secret-name.pdf", pdf), write("bank-secret-name.csv", csv)

	before := run.outboxStates(t)
	run.dropFiles(t, pdfPath, csvPath)
	run.waitRecords(t, before, "sent", 2)
	run.waitFor(t, `document.getElementById("file-status")?.dataset.state === "sent"`)
	run.screenshot(t, "files-sent", "light")

	// The phone opens both bodies.
	items, err := s.phone.Inbox(t.Context())
	if err != nil || len(items) != 2 {
		t.Fatalf("Inbox = %d items, %v", len(items), err)
	}
	var pdfItem, csvItem phonesim.InboxItem
	var keys []string
	for _, item := range items {
		if item.Err != nil || item.Change == nil || item.Change.File == nil || item.FileErr != nil {
			t.Fatalf("item %s: %v, file %v", item.ItemID, item.Err, item.FileErr)
		}
		keys = append(keys, specenc.EncodeB64(item.Change.File.Key), hex.EncodeToString(item.Change.File.Key))
		switch item.Change.File.MediaType {
		case "application/pdf":
			pdfItem = item
		case "text/csv":
			csvItem = item
		}
	}
	if !bytes.Equal(pdfItem.File, pdf) || pdfItem.Change.File.Name != "statement-secret-name.pdf" {
		t.Errorf("the PDF: %q, name %q", pdfItem.File, pdfItem.Change.File.Name)
	}
	if !bytes.Equal(csvItem.File, csv) || csvItem.Change.File.Name != "bank-secret-name.csv" {
		t.Errorf("the CSV: %q, name %q", csvItem.File, csvItem.Change.File.Name)
	}

	// The phone imports the PDF and declines the CSV file.
	version, _, err = s.phone.Decide(t.Context(), mirrorContent(t, 0), []phonesim.Result{
		{ItemID: pdfItem.ItemID, Outcome: phonesim.OutcomeApplied},
		{ItemID: csvItem.ItemID, Outcome: phonesim.OutcomeDeclined},
	})
	if err != nil {
		t.Fatal(err)
	}
	ackAll(t, s.phone)
	run.waitForVersion(t, version, 10*time.Second)
	run.waitState(t, csvItem.ItemID, "declined")
	// The imported PDF has left the outbox; a short-lived row says it was imported (memory only). The
	// status line under the head follows the last file sent, the CSV: declined, so the line goes and
	// the chip says it.
	run.waitFor(t, `document.getElementById("file-status") === null`)
	run.openWaiting(t)
	imported := `document.querySelector('#waiting-section [data-item-id="` + pdfItem.ItemID + `"]')`
	run.waitFor(t, imported+`?.dataset.state === "imported"`)
	if badge := run.evalString(t, imported+`.querySelector(".state-badge").textContent`); badge != "Imported on your iPhone" {
		t.Errorf("the imported row's badge is %q", badge)
	}
	if actions := run.evalString(t, `[...`+imported+`.querySelectorAll("button[data-action]")].map((b) => b.dataset.action).join()`); actions != "dismiss" {
		t.Errorf("an imported file offers %q, want dismiss only", actions)
	}
	row := `document.querySelector('#waiting-section [data-item-id="` + csvItem.ItemID + `"]')`
	if kind := run.evalString(t, row+`.dataset.kind`); kind != "file" {
		t.Errorf("the declined row's kind is %q", kind)
	}
	if name := run.evalString(t, row+`.querySelector("[data-file-name]").textContent`); name != "bank-secret-name.csv" {
		t.Errorf("the declined row's name is %q", name)
	}
	if actions := run.evalString(t, `[...`+row+`.querySelectorAll("button[data-action]")].map((b) => b.dataset.action).join()`); actions != "dismiss" {
		t.Errorf("a declined file offers %q, want dismiss only", actions)
	}
	run.screenshotView(t, "files-waiting", "light")
	run.screenshotView(t, "files-waiting", "dark")
	run.pressAction(t, pdfItem.ItemID, "dismiss")
	run.waitFor(t, imported+` === null`)
	run.closeWaiting(t)
	if n := fileBodies(t, s.dataDir); n != 0 {
		t.Errorf("%d bodies after the acknowledgements", n)
	}

	// A third file, withdrawn: the server deletes its item and its body.
	before = run.outboxStates(t)
	run.dropFiles(t, write("another.csv", []byte("a,b\n1,2\n")))
	third := run.waitRecords(t, before, "sent", 1)[0]
	if n := fileBodies(t, s.dataDir); n != 1 {
		t.Errorf("%d bodies while the third file waits, want 1", n)
	}
	run.pressAction(t, third, "withdraw")
	run.waitState(t, third, "withdrawn")
	if n := fileBodies(t, s.dataDir); n != 0 {
		t.Errorf("%d bodies after the withdrawal, want 0", n)
	}
	if waiting := waitingOnServer(t, s.phone); len(waiting) != 0 {
		t.Errorf("items still on the server: %v", waiting)
	}

	// Nothing of the files travelled in the clear.
	for _, secret := range append([]string{"secret-pdf-marker", "secret-csv-marker", "statement-secret-name", "bank-secret-name"}, keys...) {
		if found := s.requests.sawText(secret); len(found) != 0 {
			t.Errorf("requests carry %.24q: %v", secret, found)
		}
	}
	run.noProblems(t)
}
