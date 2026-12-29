package phonesim_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// postPlain seals any plaintext to the phone and posts it as item id.
func (b *inboxBrowser) postPlain(t *testing.T, id string, plaintext []byte) {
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
}

func rowsOf[T any](t *testing.T, c *mirrorschema.Content, name string) []T {
	t.Helper()
	table, _ := mirrorschema.TableByName(name)
	var out []T
	for _, row := range c.Tables[name] {
		object := map[string]any{}
		for i, column := range table.Columns {
			object[column.Name] = row[i]
		}
		data, _ := json.Marshal(object)
		var typed T
		if err := json.Unmarshal(data, &typed); err != nil {
			t.Fatal(err)
		}
		out = append(out, typed)
	}

	return out
}

const (
	itemUpdate    = "00000000-0000-4000-8000-0000000000a1"
	itemDelete    = "00000000-0000-4000-8000-0000000000a2"
	itemReview    = "00000000-0000-4000-8000-0000000000a3"
	itemConflict  = "00000000-0000-4000-8000-0000000000a4"
	itemRefused   = "00000000-0000-4000-8000-0000000000a5"
	reviewTx      = "274CAF84-8C06-443B-B52E-D51AF227E55A" // possible_duplicate, active in mirror-1.3.json
	reviewTxOther = "52807ADB-5B6C-4991-B44D-6F7BE0954877"
)

// A Go browser posts one item of each kind; the phone opens them, decides applied, conflicted and
// invalid, and publishes; the browser side opens the 1.3 envelope and finds the results, the
// changed rows and matching anchors.
func TestChangesEndToEnd(t *testing.T) {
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
	content, _ := readVector(t, "mirror-1.3.json")
	base := mirror13(t, content)

	// Four plain expenses of the base: update, delete, conflicted and refused.
	var pick []ledgerfixture.Transaction
	for _, tx := range rowsOf[ledgerfixture.Transaction](t, base, "transactions") {
		if tx.Type == proposal.TypeExpense && tx.ID != reviewTx && tx.ID != reviewTxOther && tx.CategoryID != nil &&
			tx.Note == nil && tx.LinkedTransactionID == nil && !slices.ContainsFunc(rowsOf[ledgerfixture.TransactionSplitLeg](t, base, "transaction_split_legs"),
			func(l ledgerfixture.TransactionSplitLeg) bool { return l.TransactionID == tx.ID }) &&
			!slices.ContainsFunc(rowsOf[ledgerfixture.Receipt](t, base, "receipts"), func(r ledgerfixture.Receipt) bool { return r.TransactionID == tx.ID }) {
			pick = append(pick, tx)
		}
		if len(pick) == 4 {
			break
		}
	}
	if len(pick) != 4 {
		t.Fatal("the base has too few plain expenses")
	}
	update, remove, conflict := pick[0], pick[1], pick[2]
	var otherCategory string
	for _, c := range rowsOf[ledgerfixture.Category](t, base, "categories") {
		if c.Kind == "expense" && c.IsArchived == false && c.ID != *update.CategoryID {
			otherCategory = c.ID
			break
		}
	}
	newAmount := update.AmountMinor + 111
	a.postPlain(t, itemUpdate, proposal.MarshalUpdate(proposal.Update{
		TransactionID: update.ID, BaseSemanticRevision: update.SemanticRevision,
		Base: proposal.Fields{
			Note:  &proposal.NoteGroup{Note: nil},
			Money: &proposal.MoneyGroup{Type: update.Type, AmountMinor: update.AmountMinor, CategoryID: update.CategoryID, SplitLegs: []proposal.Leg{}, PayeeID: update.PayeeID},
		},
		Changes: proposal.Fields{
			Note:  &proposal.NoteGroup{Note: sp("Lunch with Ana")},
			Money: &proposal.MoneyGroup{Type: update.Type, AmountMinor: newAmount, CategoryID: &otherCategory, SplitLegs: []proposal.Leg{}, PayeeID: update.PayeeID},
		},
	}))
	a.postPlain(t, itemDelete, proposal.MarshalDelete(proposal.Delete{TransactionID: remove.ID, BaseSemanticRevision: remove.SemanticRevision}))
	a.postPlain(t, itemReview, proposal.MarshalReview(proposal.Review{TransactionID: reviewTx, Dismiss: []string{"possible_duplicate"}}))
	a.postPlain(t, itemConflict, proposal.MarshalDelete(proposal.Delete{TransactionID: conflict.ID, BaseSemanticRevision: conflict.SemanticRevision + 5}))
	a.postPlain(t, itemRefused, proposal.MarshalDelete(proposal.Delete{TransactionID: pick[3].ID, BaseSemanticRevision: 0}))

	// The phone opens all five through internal/proposal.
	items, err := phone.Inbox(ctx)
	if err != nil || len(items) != 5 {
		t.Fatalf("Inbox = %d items, %v", len(items), err)
	}
	for _, item := range items {
		if item.Err != nil || item.Change == nil || (item.ItemID == itemUpdate) != (item.Change.Update != nil) ||
			(item.ItemID == itemReview) != (item.Change.Review != nil) {
			t.Errorf("item %s: %v, %+v", item.ItemID, item.Err, item.Change)
		}
	}

	now = now.Add(time.Minute)
	_, envelope, err := phone.Decide(ctx, content, []phonesim.Result{
		{ItemID: itemUpdate, Outcome: phonesim.OutcomeApplied},
		{ItemID: itemDelete, Outcome: phonesim.OutcomeApplied},
		{ItemID: itemReview, Outcome: phonesim.OutcomeApplied},
		{ItemID: itemConflict, Outcome: phonesim.OutcomeConflicted},
		{ItemID: itemRefused, Outcome: phonesim.OutcomeInvalid, Reason: "change_refused"},
	})
	if err != nil {
		t.Fatal(err)
	}
	opened, err := a.open(t, phone, envelope)
	if err != nil || opened.Header.SchemaMinor != 3 {
		t.Fatalf("the browser cannot open the 1.3 envelope: %v", err)
	}
	c := opened.Mirror
	if !slices.Equal(c.Inbox.Accepts, phonesim.AcceptedKinds) || len(c.Inbox.Accepts) != 6 || len(c.Inbox.Outcomes) != 5 {
		t.Fatalf("inbox %+v", c.Inbox)
	}
	for _, o := range c.Inbox.Outcomes {
		var wantTx *string
		switch o.ItemID {
		case itemUpdate:
			wantTx = &update.ID
		case itemReview:
			id := reviewTx
			wantTx = &id
		}
		if (o.TransactionID == nil) != (wantTx == nil) || (wantTx != nil && *o.TransactionID != *wantTx) {
			t.Errorf("outcome %s transaction_id %v, want %v", o.ItemID, o.TransactionID, wantTx)
		}
		if (o.Outcome == phonesim.OutcomeInvalid) != (o.Reason != nil) {
			t.Errorf("outcome %+v", o)
		}
		if o.ItemID == itemConflict && o.Outcome != phonesim.OutcomeConflicted {
			t.Errorf("conflicted item recorded as %s", o.Outcome)
		}
	}

	transactions := rowsOf[ledgerfixture.Transaction](t, c, "transactions")
	find := func(id string) *ledgerfixture.Transaction {
		for i := range transactions {
			if transactions[i].ID == id {
				return &transactions[i]
			}
		}

		return nil
	}
	if got := find(update.ID); got == nil || got.Note == nil || *got.Note != "Lunch with Ana" || got.AmountMinor != newAmount ||
		*got.CategoryID != otherCategory || got.SemanticRevision != update.SemanticRevision+1 {
		t.Errorf("updated row: %+v", got)
	}
	entries := rowsOf[ledgerfixture.LedgerEntry](t, c, "ledger_entries")
	for _, e := range entries {
		if e.TransactionID == update.ID && e.AmountMinor != newAmount {
			t.Errorf("entry %+v keeps the old amount", e)
		}
	}
	if find(remove.ID) != nil {
		t.Error("the deleted transaction is still in the mirror")
	}
	for _, e := range entries {
		if e.TransactionID == remove.ID {
			t.Errorf("entry %+v of the deleted transaction remains", e)
		}
	}
	if got := find(conflict.ID); got == nil || got.SemanticRevision != conflict.SemanticRevision {
		t.Errorf("the conflicted transaction changed: %+v", got)
	}
	if got := find(pick[3].ID); got == nil {
		t.Error("the invalid item deleted its transaction")
	}
	for _, r := range rowsOf[ledgerfixture.TransactionReviewReason](t, c, mirrorschema.TableReviewReasons) {
		wantStatus := mirrorschema.ReviewActive
		if r.TransactionID == reviewTx && r.Reason == "possible_duplicate" {
			wantStatus = mirrorschema.ReviewDismissed
		}
		if r.TransactionID == reviewTxOther && r.Reason == "missing_payee" || r.TransactionID != reviewTx && r.Status == mirrorschema.ReviewDismissed {
			continue // the base's own dismissed row, and an untouched active one
		}
		if r.Status != wantStatus {
			t.Errorf("reason %+v, want status %s", r, wantStatus)
		}
	}
	if got := find(reviewTx); got == nil || got.SemanticRevision != 1 {
		t.Errorf("the review answer did not advance the revision: %+v", got)
	}
	if got := len(c.Tables["transactions"]); got != len(base.Tables["transactions"])-1 {
		t.Errorf("transactions: %d, want one fewer than the base", got)
	}
	if mismatch := mirrorschema.CompareAnchors(c.Anchors, mirrorschema.ComputeAnchors(c)); len(mismatch) != 0 {
		t.Errorf("anchors do not match the tables: %v", mismatch)
	}
	if mirrorschema.Load(c) != nil {
		t.Error("the snapshot does not load")
	}
	// The anchors moved: the deleted and updated expenses changed the balance.
	if balanceOf(t, c, remove.AccountID) == balanceOf(t, base, remove.AccountID) {
		t.Error("the anchors did not move")
	}
}

func mirror13(t *testing.T, content []byte) *mirrorschema.Content {
	t.Helper()
	c, err := mirrorschema.Parse(content, 3, 3)
	if err != nil {
		t.Fatal(err)
	}

	return c
}

// A Phase 2 phone publishes 1.2 with only transaction.create.v1 and no review table, whatever the
// base.
func TestPhase2PhoneKeepsOldShape(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	phone, err := phonesim.New(phonesim.WithPhase2())
	if err != nil {
		t.Fatal(err)
	}
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	a := newInboxBrowser(t, s, phone, "A")
	content, _ := readVector(t, "mirror-1.3.json")
	_, envelope, err := phone.PublishInbox(ctx, content)
	if err != nil {
		t.Fatal(err)
	}
	opened, err := a.open(t, phone, envelope)
	if err != nil || opened.Header.SchemaMinor != 2 || !slices.Equal(opened.Mirror.Inbox.Accepts, phonesim.Phase2AcceptedKinds) {
		t.Fatalf("Phase 2 snapshot: %v", err)
	}
	if _, ok := opened.Mirror.Tables[mirrorschema.TableReviewReasons]; ok {
		t.Error("a 1.2 snapshot carries the review table")
	}
	// A conflicted result is only for updates and deletions.
	a.post(t, itemExpense, expenseOf(100, "Shop"))
	if _, _, err := phone.Decide(ctx, content, []phonesim.Result{{ItemID: itemExpense, Outcome: phonesim.OutcomeConflicted}}); err == nil {
		t.Error("a create was recorded as conflicted")
	}
}

// A base with the product tables is published at 1.5. Deleting the transaction of its receipt also
// removes its reporting date and the quantities of its lines, so that the snapshot still loads.
func TestDeletingAReceiptWithQuantities(t *testing.T) {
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
	content, counts := readVector(t, "mirror-1.5.json")
	if counts[mirrorschema.TableLineQuantities] == 0 || counts[mirrorschema.TableReportingDates] == 0 {
		t.Fatal("the base has no quantity or no reporting date")
	}
	snapshot := func(envelope []byte) *mirrorschema.Content {
		opened, err := a.open(t, phone, envelope)
		if err != nil || opened.Header.SchemaMinor != 5 {
			t.Fatalf("1.5 snapshot: %v", err)
		}

		return opened.Mirror
	}
	_, envelope, err := phone.PublishInbox(ctx, content)
	if err != nil {
		t.Fatal(err)
	}
	receipt := rowsOf[ledgerfixture.Receipt](t, snapshot(envelope), "receipts")[0]
	a.postPlain(t, itemDelete, proposal.MarshalDelete(proposal.Delete{TransactionID: receipt.TransactionID}))
	if _, envelope, err = phone.Decide(ctx, content, []phonesim.Result{{ItemID: itemDelete, Outcome: phonesim.OutcomeApplied}}); err != nil {
		t.Fatal(err)
	}
	after := snapshot(envelope)
	for _, table := range []string{"receipts", "receipt_lines", mirrorschema.TableLineQuantities, mirrorschema.TableReportingDates} {
		if len(after.Tables[table]) != 0 {
			t.Errorf("%s: %d rows left", table, len(after.Tables[table]))
		}
	}
	if len(after.Tables[mirrorschema.TableProducts]) != counts[mirrorschema.TableProducts] {
		t.Error("the products changed")
	}
}
