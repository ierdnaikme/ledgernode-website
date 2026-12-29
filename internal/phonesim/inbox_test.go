package phonesim_test

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Row keys of the mirror-1.1.json fixture.
const (
	accCurrent   = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2"
	accSavings   = "0A112BD6-C903-4135-9F01-B31AEEC0E050"
	catGroceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9"
	catSalary    = "7CEFDA1F-8773-4E25-9AF4-D0D3D1493B55"
	payeeAlfa    = "1B676976-85C5-4E10-AD95-8673FF4B024F"
	tagHoliday   = "484C4459-1BA7-44A0-82B0-E7D21CF41727"
)

func sp(s string) *string { return &s }

// inboxBrowser is a paired Go browser that can sign: its signing key is an ECDSA key.
type inboxBrowser struct {
	*browser
	signer *ecdsa.PrivateKey
	phone  *phonesim.Phone
}

func newInboxBrowser(t *testing.T, s *server, phone *phonesim.Phone, vectorName string) *inboxBrowser {
	t.Helper()
	b := newBrowser(t, s, vectorName)
	signer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	public, _ := signer.PublicKey.Bytes()
	b.signing = specenc.EncodeB64(public)
	if err := phone.CompletePairing(t.Context(), b.start(t)); err != nil {
		t.Fatal(err)
	}
	if err := b.verify(t); err != nil {
		t.Fatal(err)
	}

	return &inboxBrowser{browser: b, signer: signer, phone: phone}
}

// post seals a proposal to the phone and posts it with the browser's token.
func (b *inboxBrowser) post(t *testing.T, id string, p proposal.Proposal) []byte {
	t.Helper()

	return b.postText(t, id, proposal.Marshal(p))
}

// postText is post for the plaintext of any kind.
func (b *inboxBrowser) postText(t *testing.T, id string, plaintext []byte) []byte {
	t.Helper()
	phoneKey, _ := specenc.DecodeB64(b.phone.InboxPublicKey(), 65)
	item, err := inboxenv.Seal(inboxenv.SealInput{
		InstallationID: b.phone.State().InstallationID, ItemID: id, BrowserDeviceID: b.deviceID,
		CreatedAtMs: 1790000000000, PhoneInboxPublicKey: phoneKey, Proposal: plaintext,
	}, b.signer)
	if err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequestWithContext(t.Context(), "POST", b.server.URL+"/v1/inbox", bytes.NewReader(item))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/octet-stream")
	request.Header.Set("Authorization", "Bearer "+b.token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != 200 {
		t.Fatalf("POST /v1/inbox = %d", response.StatusCode)
	}

	return plaintext
}

func (b *inboxBrowser) mine(t *testing.T) []map[string]any {
	t.Helper()
	status, data := b.call(t, "GET", "/v1/inbox/mine", "", b.token)
	var out struct {
		Items []map[string]any `json:"items"`
	}
	if status != 200 || json.Unmarshal(data, &out) != nil {
		t.Fatalf("mine = %d %s", status, data)
	}

	return out.Items
}

func expenseOf(amount int64, payeeName string) proposal.Proposal {
	return proposal.Proposal{Kind: proposal.Kind, V: proposal.Version, Transaction: &proposal.Transaction{
		AccountID: accCurrent, AmountMinor: amount, CategoryID: sp(catGroceries), Currency: "EUR", PayeeName: sp(payeeName),
		SplitLegs: []proposal.Leg{}, TagIDs: []string{}, TransactionDate: "2026-11-09", Type: proposal.TypeExpense,
	}}
}

func balanceOf(t *testing.T, c *mirrorschema.Content, account string) int64 {
	t.Helper()
	for _, row := range c.Anchors.AccountBalances {
		if row.AccountID == account {
			return row.BalanceMinor
		}
	}
	t.Fatalf("no balance for %s", account)

	return 0
}

const (
	itemExpense = "00000000-0000-4000-8000-000000000001"
	itemIncome  = "00000000-0000-4000-8000-000000000002"
	itemSplit   = "00000000-0000-4000-8000-000000000003"
	itemDecline = "00000000-0000-4000-8000-000000000004"
	itemInvalid = "00000000-0000-4000-8000-000000000005"
)

func TestInboxEndToEnd(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	now := time.Unix(1_790_000_000, 0)
	phone, err := phonesim.New(phonesim.WithClock(func() time.Time { return now }))
	if err != nil {
		t.Fatal(err)
	}
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	a := newInboxBrowser(t, s, phone, "A")
	content, counts := readVector(t, "mirror-1.1.json")

	// The phone publishes 1.3 from its first snapshot: accepts and no results.
	version, envelope, err := phone.PublishInbox(ctx, content)
	if err != nil || version != 1 {
		t.Fatalf("PublishInbox = %d, %v", version, err)
	}
	first, err := a.open(t, phone, envelope)
	if err != nil || first.Header.SchemaMinor != 3 || first.Mirror.Inbox == nil ||
		!slices.Equal(first.Mirror.Inbox.Accepts, phonesim.AcceptedKinds) || len(first.Mirror.Inbox.Outcomes) != 0 {
		t.Fatalf("first snapshot: %v", err)
	}
	if len(first.Mirror.Tables["transactions"]) != counts["transactions"] {
		t.Fatal("the base changed")
	}
	before := balanceOf(t, first.Mirror, accCurrent)

	// The browser posts five entries.
	sent := map[string][]byte{}
	sent[itemExpense] = a.post(t, itemExpense, expenseOf(1250, "Corner Café"))
	income := expenseOf(300000, "")
	income.Transaction.Type, income.Transaction.CategoryID, income.Transaction.PayeeName = proposal.TypeIncome, sp(catSalary), nil
	income.Transaction.PayeeID, income.Transaction.TagIDs, income.Transaction.Note = sp(payeeAlfa), []string{tagHoliday}, sp("November")
	sent[itemIncome] = a.post(t, itemIncome, income)
	split := expenseOf(1000, "Corner Café")
	split.Transaction.CategoryID = nil
	split.Transaction.SplitLegs = []proposal.Leg{{AmountMinor: 600, CategoryID: catGroceries}, {AmountMinor: 400, CategoryID: "6B9CD778-979F-41BB-8115-87248800A602"}}
	sent[itemSplit] = a.post(t, itemSplit, split)
	sent[itemDecline] = a.post(t, itemDecline, expenseOf(500, "Skip me"))
	sent[itemInvalid] = a.post(t, itemInvalid, expenseOf(700, "Gone"))

	// The phone opens every item and gets the identical proposal back.
	items, err := phone.Inbox(ctx)
	if err != nil || len(items) != 5 {
		t.Fatalf("Inbox = %d items, %v", len(items), err)
	}
	for _, item := range items {
		if item.Err != nil || !item.Authentic || item.BrowserDeviceID != a.deviceID || string(item.Proposal) != string(sent[item.ItemID]) {
			t.Errorf("item %s: %v, proposal %s", item.ItemID, item.Err, item.Proposal)
		}
	}

	// It decides: applied (expense, income, split), declined, invalid.
	now = now.Add(time.Minute)
	version, envelope, err = phone.Decide(ctx, content, []phonesim.Result{
		{ItemID: itemExpense, Outcome: phonesim.OutcomeApplied},
		{ItemID: itemIncome, Outcome: phonesim.OutcomeApplied},
		{ItemID: itemSplit, Outcome: phonesim.OutcomeApplied},
		{ItemID: itemDecline, Outcome: phonesim.OutcomeDeclined},
		{ItemID: itemInvalid, Outcome: phonesim.OutcomeInvalid, Reason: "category_unavailable"},
	})
	if err != nil || version != 2 {
		t.Fatalf("Decide = %d, %v", version, err)
	}
	opened, err := a.open(t, phone, envelope)
	if err != nil {
		t.Fatalf("the browser cannot open the 1.2 envelope: %v", err)
	}
	c := opened.Mirror
	if opened.Header.SchemaMinor != 3 || c.Inbox == nil || len(c.Inbox.Outcomes) != 5 {
		t.Fatalf("snapshot 2: minor %d, inbox %+v", opened.Header.SchemaMinor, c.Inbox)
	}
	// Results: sorted by item_id, reason only on invalid, transaction_id only on applied (and only
	// for the simple entries).
	for i, o := range c.Inbox.Outcomes {
		if i > 0 && c.Inbox.Outcomes[i-1].ItemID >= o.ItemID {
			t.Errorf("outcomes are not sorted by item_id")
		}
		wantReason := o.Outcome == phonesim.OutcomeInvalid
		wantTransaction := o.Outcome == phonesim.OutcomeApplied && o.ItemID != itemSplit
		if (o.Reason != nil) != wantReason || (o.TransactionID != nil) != wantTransaction || o.BrowserDeviceID != a.deviceID {
			t.Errorf("outcome %+v", o)
		}
		if wantTransaction && *o.TransactionID != phonesim.TransactionID(o.ItemID) {
			t.Errorf("transaction id %s", *o.TransactionID)
		}
	}
	// The two simple entries are in the tables: two transactions, four entries, a new payee, a tag
	// link and, if needed, a category ledger account; the split added nothing.
	if got := len(c.Tables["transactions"]); got != counts["transactions"]+2 {
		t.Errorf("transactions: %d, want %d", got, counts["transactions"]+2)
	}
	if got := len(c.Tables["ledger_entries"]); got != counts["ledger_entries"]+4 {
		t.Errorf("ledger_entries: %d, want %d", got, counts["ledger_entries"]+4)
	}
	if got := len(c.Tables["payees"]); got != counts["payees"]+1 {
		t.Errorf("payees: %d, want %d (Corner Café is new, Supermarket Alfa exists)", got, counts["payees"]+1)
	}
	if got := len(c.Tables["transaction_tags"]); got != counts["transaction_tags"]+1 {
		t.Errorf("transaction_tags: %d", got)
	}
	// The manual entries have source manual, and the anchors match the tables and moved.
	found := false
	table, _ := mirrorschema.TableByName("transactions")
	for _, row := range c.Tables["transactions"] {
		if row[0] == phonesim.TransactionID(itemExpense) {
			found = row[table.Index("source")] == "manual" && row[table.Index("amount_minor")] == int64(1250)
		}
	}
	if !found {
		t.Error("the expense row is missing or not a manual entry of 1250")
	}
	if mismatch := mirrorschema.CompareAnchors(c.Anchors, mirrorschema.ComputeAnchors(c)); len(mismatch) != 0 {
		t.Errorf("anchors do not match the tables: %v", mismatch)
	}
	if after := balanceOf(t, c, accCurrent); after != before-1250+300000 {
		t.Errorf("balance %d, want %d", after, before-1250+300000)
	}

	// The phone acknowledges; the browser's mine is empty. An acknowledged item is gone.
	if len(a.mine(t)) != 5 {
		t.Fatal("the items left the server before the acknowledgement")
	}
	for _, id := range []string{itemExpense, itemIncome, itemSplit, itemDecline, itemInvalid} {
		if err := phone.Ack(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	if err := phone.Ack(ctx, itemExpense); err != nil {
		t.Fatalf("a second acknowledgement: %v", err)
	}
	if left := a.mine(t); len(left) != 0 {
		t.Errorf("mine after the acknowledgement: %v", left)
	}

	// Decisions are kept: a later snapshot from the same base carries the same results and rows,
	// and a state file round trip keeps them.
	again, err := phonesim.FromState(phone.State(), phonesim.WithClock(func() time.Time { return now }))
	if err != nil {
		t.Fatal(err)
	}
	_, envelope, err = again.PublishInbox(ctx, content)
	if err != nil {
		t.Fatal(err)
	}
	third, err := (&browser{}).openWith(t, a, again, envelope, 2)
	if err != nil || len(third.Mirror.Inbox.Outcomes) != 5 || len(third.Mirror.Tables["transactions"]) != counts["transactions"]+2 {
		t.Fatalf("the replay lost decisions: %v", err)
	}
	// A second Decide for an item that is no longer waiting is an error.
	if _, _, err := again.Decide(ctx, content, []phonesim.Result{{ItemID: itemExpense, Outcome: phonesim.OutcomeDeclined}}); err == nil {
		t.Error("deciding an acknowledged item succeeded")
	}

	// 91 days later the results have left the window; the rows stay (they are in the ledger).
	late, err := phonesim.FromState(phone.State(), phonesim.WithClock(func() time.Time { return now.Add(91 * 24 * time.Hour) }))
	if err != nil {
		t.Fatal(err)
	}
	_, envelope, err = late.PublishInbox(ctx, content)
	if err != nil {
		t.Fatal(err)
	}
	fourth, err := (&browser{}).openWith(t, a, late, envelope, 3)
	if err != nil || len(fourth.Mirror.Inbox.Outcomes) != 0 || len(fourth.Mirror.Tables["transactions"]) != counts["transactions"]+2 {
		t.Fatalf("after 91 days: %v", err)
	}
}

// openWith opens an envelope with the browser's keys and a state that has seen version-1 envelopes.
func (*browser) openWith(t *testing.T, b *inboxBrowser, phone *phonesim.Phone, envelope []byte, highest int64) (*mirrorschema.Opened, error) {
	t.Helper()
	signing, _ := specenc.DecodeB64(phone.SigningPublicKey(), 65)

	return mirrorschema.OpenEnvelope(envelope,
		mirrorenv.Pins{InstallationID: phone.State().InstallationID, PhoneSigningPublicKey: signing},
		mirrorenv.Self{DeviceID: b.deviceID, RecipientKey: b.recipient}, mirrorenv.State{HighestVersion: highest - 1}, mirrorschema.SupportedMinor)
}

func TestResultsShipOnlyForPairedBrowsers(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	phone, err := phonesim.New()
	if err != nil {
		t.Fatal(err)
	}
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	a, b := newInboxBrowser(t, s, phone, "A"), newInboxBrowser(t, s, phone, "B")
	content, _ := readVector(t, "mirror-1.1.json")
	a.post(t, itemExpense, expenseOf(100, "A shop"))
	b.post(t, itemDecline, expenseOf(200, "B shop"))
	_, envelope, err := phone.Decide(ctx, content, []phonesim.Result{
		{ItemID: itemExpense, Outcome: phonesim.OutcomeApplied}, {ItemID: itemDecline, Outcome: phonesim.OutcomeDeclined},
	})
	if err != nil {
		t.Fatal(err)
	}
	opened, err := b.open(t, phone, envelope)
	if err != nil || len(opened.Mirror.Inbox.Outcomes) != 2 {
		t.Fatalf("both results ship while both browsers are paired: %v", err)
	}
	// Revoking A drops A's result (and its items, on the server) from the next snapshot; the row it
	// added stays, because the entry is in the ledger.
	if err := phone.Revoke(ctx, a.deviceID); err != nil {
		t.Fatal(err)
	}
	_, envelope, err = phone.PublishInbox(ctx, content)
	if err != nil {
		t.Fatal(err)
	}
	opened, err = b.open(t, phone, envelope)
	if err != nil || len(opened.Mirror.Inbox.Outcomes) != 1 || opened.Mirror.Inbox.Outcomes[0].BrowserDeviceID != b.deviceID {
		t.Fatalf("after revoking A: %v, %+v", err, opened.Mirror.Inbox)
	}
}

func TestDecideRefusesWhatItCannotPost(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	phone, err := phonesim.New()
	if err != nil {
		t.Fatal(err)
	}
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	a := newInboxBrowser(t, s, phone, "A")
	content, _ := readVector(t, "mirror-1.1.json")
	bad := expenseOf(100, "Shop")
	bad.Transaction.AccountID = "NO-SUCH-ACCOUNT"
	a.post(t, itemExpense, bad)
	if _, _, err := phone.Decide(ctx, content, []phonesim.Result{{ItemID: itemExpense, Outcome: phonesim.OutcomeApplied}}); err == nil ||
		!strings.Contains(err.Error(), "no account") {
		t.Errorf("Decide for an unknown account: %v", err)
	}
	if _, _, err := phone.Decide(ctx, content, []phonesim.Result{{ItemID: itemIncome, Outcome: phonesim.OutcomeDeclined}}); err == nil {
		t.Error("Decide for an item that is not waiting succeeded")
	}
	if _, err := phonesim.ParseResult("invalid", itemIncome); err == nil {
		t.Error("an invalid result without a reason was accepted")
	}
	if _, err := phonesim.ParseResult("declined", itemIncome+":x"); err == nil {
		t.Error("a declined result with a reason was accepted")
	}
	if r, err := phonesim.ParseResult("invalid", itemIncome+":text_invalid"); err != nil || r.Reason != "text_invalid" {
		t.Errorf("ParseResult = %+v, %v", r, err)
	}
}

// A server that keeps withdrawn items: the simulator drops what a later item of the same browser
// names, at that fetch and at every later one, and acknowledges it.
func TestWithdrawnItemsAreDropped(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	phone, err := phonesim.New()
	if err != nil {
		t.Fatal(err)
	}
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	a, b := newInboxBrowser(t, s, phone, "A"), newInboxBrowser(t, s, phone, "B")
	shown := func() []string {
		t.Helper()
		items, err := phone.Inbox(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, item := range items {
			if item.Err != nil {
				t.Fatalf("%s: %v", item.ItemID, item.Err)
			}
			ids = append(ids, item.ItemID)
		}
		slices.Sort(ids)

		return ids
	}
	a.post(t, itemExpense, expenseOf(100, "Undone"))
	b.postText(t, itemDecline, proposal.MarshalWithdraw(proposal.Marshal(expenseOf(300, "Another browser")), []string{itemExpense}))
	if got := shown(); !slices.Equal(got, []string{itemExpense, itemDecline}) {
		t.Fatalf("another browser's list counted: %v", got)
	}
	a.postText(t, itemIncome, proposal.MarshalWithdraw(proposal.Marshal(expenseOf(200, "Later")), []string{itemExpense}))
	if got := shown(); !slices.Equal(got, []string{itemIncome, itemDecline}) {
		t.Fatalf("after the list: %v", got)
	}
	if left := a.mine(t); len(left) != 1 || left[0]["item_id"] != itemIncome {
		t.Errorf("the dropped item was not acknowledged: %v", left)
	}
	// The later item is decided and gone, and the server delivers the old one again, alone.
	if err := phone.Ack(ctx, itemIncome); err != nil {
		t.Fatal(err)
	}
	a.post(t, itemExpense, expenseOf(100, "Undone"))
	if got := shown(); !slices.Equal(got, []string{itemDecline}) {
		t.Fatalf("the item came back: %v", got)
	}
}
