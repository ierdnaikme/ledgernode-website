package webtest

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

// outboxStatesScript reads the outbox store's records as [itemId, state] pairs.
const outboxStatesScript = `(async () => {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("ln-web");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const records = await new Promise((resolve, reject) => {
    const request = db.transaction("outbox").objectStore("outbox").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return JSON.stringify(records.map((r) => [r.itemId, r.state]));
})()`

func (r *appRun) outboxStates(t *testing.T) map[string]string {
	t.Helper()
	raw, err := chromedp.Run(r.ctx, chromedp.Evaluate[string](outboxStatesScript, chromedp.EvalAwaitPromise))
	if err != nil {
		t.Fatalf("read the outbox: %v", err)
	}
	var pairs [][2]string
	if err := json.Unmarshal([]byte(raw), &pairs); err != nil {
		t.Fatalf("bad outbox report %q: %v", raw, err)
	}
	states := map[string]string{}
	for _, pair := range pairs {
		states[pair[0]] = pair[1]
	}

	return states
}

// TestEntryFormSendsToThePhone adds an expense with a new payee and a split income through the
// quick-entry palette, then finds two sent records in the outbox, and the phone opens the same two
// proposals.
func TestEntryFormSendsToThePhone(t *testing.T) {
	s, run := newInboxSession(t)
	before := run.outboxStates(t)
	version, _, err := s.phone.PublishInbox(t.Context(), mirrorContent(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
	run.openTab(t, "transactions")
	run.openQuick(t)

	today := run.evalString(t, `(() => { const d = new Date(); const p = (n) => String(n).padStart(2, "0"); return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()); })()`)

	// The empty palette, then a payee being typed (screenshots for review, both schemes).
	for _, scheme := range []string{"light", "dark"} {
		run.screenshot(t, "quick-add-empty", scheme)
	}
	run.js(t, `document.getElementById("qe-word-payee").click()`)
	run.waitFor(t, `document.getElementById("qe-word-input") !== null`)
	run.setInput(t, "qe-word-input", "super")
	run.waitFor(t, `document.querySelector('#qe-options [data-option-id]') !== null`)
	for _, scheme := range []string{"light", "dark"} {
		run.screenshot(t, "quick-add-payee", scheme)
	}

	// An expense with a new payee.
	run.newPayee(t, "Kiosk Nou")
	run.pickWord(t, "category", "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9")
	run.setInput(t, "qe-amount", "4,20")
	run.setInput(t, "qe-note", "newspaper")
	run.sendQuick(t)
	run.waitFor(t, `document.getElementById("qe-amount").value === "" && document.getElementById("qe-add-another").parentElement.textContent.includes("1 sent")`)

	// A split income.
	run.js(t, `document.getElementById("qe-type-income").click()`)
	run.pickWord(t, "category", "__split")
	run.waitFor(t, `document.getElementById("qe-leg-1-amount") !== null`)
	run.selectValue(t, "qe-leg-0-category", "7CEFDA1F-8773-4E25-9AF4-D0D3D1493B55")
	run.setInput(t, "qe-leg-0-amount", "1000")
	run.selectValue(t, "qe-leg-1-category", "172C323A-EB13-437A-A197-C5973C64D4C6")
	run.setInput(t, "qe-leg-1-amount", "250,50")
	run.setInput(t, "qe-amount", "1250,50")
	// D10: the palette fits the page at desktop width and at iPad portrait width.
	for _, width := range []int64{1280, 820} {
		if _, err := chromedp.Call(run.ctx, emulation.SetDeviceMetricsOverride,
			emulation.SetDeviceMetricsOverrideParams{Width: width, Height: 1180, DeviceScaleFactor: 1}); err != nil {
			t.Fatal(err)
		}
		if run.evalString(t, fmt.Sprintf(`String(document.documentElement.scrollWidth > %d)`, width)) == "true" {
			t.Errorf("the page scrolls horizontally at %d px with the palette open", width)
		}
		if width == 1280 {
			for _, scheme := range []string{"light", "dark"} {
				run.screenshot(t, "quick-add-split", scheme)
			}
		}
		run.screenshot(t, fmt.Sprintf("quick-add-split-%d", width), "light")
	}
	run.sendQuick(t)
	run.waitFor(t, `document.getElementById("qe-amount").value === ""`)

	var added []string
	deadline := time.Now().Add(10 * time.Second)
	for {
		added = added[:0]
		states := run.outboxStates(t)
		sent := 0
		for id, state := range states {
			if _, old := before[id]; !old {
				added = append(added, id)
				if state == "sent" {
					sent++
				}
			}
		}
		if len(added) == 2 && sent == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("want two new sent records, have %v", states)
		}
		time.Sleep(100 * time.Millisecond)
	}

	items, err := s.phone.Inbox(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	opened := map[string]string{}
	for _, item := range items {
		if slices.Contains(added, item.ItemID) {
			if item.Err != nil {
				t.Fatalf("item %s does not open: %v", item.ItemID, item.Err)
			}
			opened[item.ItemID] = string(item.Proposal)
		}
	}
	want := []string{
		`{"kind":"transaction.create","transaction":{"account_id":"2C2DEB60-E7D6-463C-B86F-BA9013B566A2","amount_minor":420,` +
			`"category_id":"6DDA1338-3695-4A38-AEDB-689CDB2FD6A9","currency":"EUR","note":"newspaper","payee_id":null,` +
			`"payee_name":"Kiosk Nou","split_legs":[],"tag_ids":[],"to_account_id":null,"to_amount_minor":null,"to_currency":null,` +
			`"transaction_date":"` + today + `","type":"expense"},"v":1}`,
		`{"kind":"transaction.create","transaction":{"account_id":"2C2DEB60-E7D6-463C-B86F-BA9013B566A2","amount_minor":125050,` +
			`"category_id":null,"currency":"EUR","note":null,"payee_id":null,"payee_name":null,"split_legs":[` +
			`{"amount_minor":100000,"category_id":"7CEFDA1F-8773-4E25-9AF4-D0D3D1493B55","note":null},` +
			`{"amount_minor":25050,"category_id":"172C323A-EB13-437A-A197-C5973C64D4C6","note":null}],"tag_ids":[],` +
			`"to_account_id":null,"to_amount_minor":null,"to_currency":null,"transaction_date":"` + today + `","type":"income"},"v":1}`,
	}
	var got []string
	for _, text := range opened {
		got = append(got, text)
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("the phone opened\n%v\nwant\n%v", got, want)
	}
	// Leave the server's inbox empty for the tests that follow.
	for _, id := range added {
		if err := s.phone.Ack(t.Context(), id); err != nil {
			t.Fatal(err)
		}
	}
}
