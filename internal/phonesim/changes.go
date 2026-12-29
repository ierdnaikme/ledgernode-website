package phonesim

import (
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

// This file is test code that stands in for the phone's save path when an update, a deletion or a
// review answer is applied (spec/inbox.md part 6). It changes the mirror tables the way the phone's
// write would, for simple unsplit expenses and incomes only. The caller computes the anchors again
// afterwards (trap 11). The simulator does not check conflicts: the test decides conflicted itself.

// AcceptedKinds is what the simulator's inbox takes, as the mirror's inbox.accepts lists it from
// Phase 3 on, Part B's file.import and the signed withdrawals included.
var AcceptedKinds = []string{
	"file.import.v1", "inbox.withdraw.v1", "transaction.create.v1", "transaction.delete.v1", "transaction.review.v1", "transaction.update.v1",
}

// Phase2AcceptedKinds is what a Phase 2 phone lists (WithPhase2).
var Phase2AcceptedKinds = []string{"transaction.create.v1"}

// WithPhase2 makes the phone publish schema 1.2 with only transaction.create.v1 in accepts, like a
// Phase 2 phone, for tests of a browser in front of one.
func WithPhase2() Option { return func(c *config) { c.phase2 = true } }

func remove[T any](t tables, name string, drop func(T) bool) error {
	rows, err := read[T](t, name)
	if err != nil {
		return err
	}
	kept := rows[:0:0]
	for _, row := range rows {
		if !drop(row) {
			kept = append(kept, row)
		}
	}
	if kept == nil {
		kept = []T{}
	}
	raw, err := json.Marshal(kept)
	if err != nil {
		return err
	}
	t[name] = raw

	return nil
}

// applyChange applies one applied proposal of a Phase 3 kind. It returns the transaction ID the
// result carries: the target for an update or a review answer, "" for a deletion.
func applyChange(t tables, itemID string, d *proposal.Decoded, decidedAt time.Time) (string, error) {
	stamp := decidedAt.UTC().Format(time.RFC3339)
	switch {
	case d.Update != nil:
		return d.Update.TransactionID, applyUpdate(t, itemID, d.Update, stamp)
	case d.Delete != nil:
		return "", applyDelete(t, d.Delete.TransactionID)
	case d.Review != nil:
		return d.Review.TransactionID, applyReview(t, d.Review, stamp)
	}

	return "", fmt.Errorf("phonesim: item %s: not a change", itemID)
}

func applyUpdate(t tables, itemID string, u *proposal.Update, stamp string) error {
	transactions, err := read[ledgerfixture.Transaction](t, "transactions")
	if err != nil {
		return err
	}
	index := slices.IndexFunc(transactions, func(r ledgerfixture.Transaction) bool { return r.ID == u.TransactionID })
	if index < 0 {
		return fmt.Errorf("phonesim: item %s: no transaction %s", itemID, u.TransactionID)
	}
	row := transactions[index]
	legs, err := read[ledgerfixture.TransactionSplitLeg](t, "transaction_split_legs")
	if err != nil {
		return err
	}
	if (row.Type != proposal.TypeExpense && row.Type != proposal.TypeIncome) ||
		slices.ContainsFunc(legs, func(l ledgerfixture.TransactionSplitLeg) bool { return l.TransactionID == row.ID }) {
		return fmt.Errorf("phonesim: item %s: transaction %s is not a simple expense or income", itemID, row.ID)
	}
	changes := u.Changes
	if changes.Date != nil {
		row.TransactionDate = *changes.Date
	}
	if changes.Account != nil {
		row.AccountID, row.Currency = changes.Account.AccountID, changes.Account.Currency
	}
	if m := changes.Money; m != nil {
		if (m.Type != proposal.TypeExpense && m.Type != proposal.TypeIncome) || len(m.SplitLegs) != 0 || m.CategoryID == nil {
			return fmt.Errorf("phonesim: item %s: the simulator updates simple expenses and incomes only", itemID)
		}
		payeeID, err := resolvePayee(t, &proposal.Transaction{PayeeID: m.PayeeID, PayeeName: m.PayeeName}, stamp, itemID)
		if err != nil {
			return err
		}
		row.Type, row.AmountMinor, row.CategoryID, row.PayeeID = m.Type, m.AmountMinor, m.CategoryID, payeeID
	}
	if changes.Note != nil {
		row.Note = changes.Note.Note
	}
	row.UpdatedAt = stamp
	row.SemanticRevision++
	kind := "expense"
	if row.Type == proposal.TypeIncome {
		kind = "income"
	}
	if err := checkRefs(t, itemID, row, kind); err != nil {
		return err
	}
	transactions[index] = row
	if err := write(t, "transactions", transactions, func(r ledgerfixture.Transaction) string { return r.ID }); err != nil {
		return err
	}
	if changes.Tags != nil {
		if err := replaceTags(t, itemID, row.ID, changes.Tags.TagIDs, stamp); err != nil {
			return err
		}
	}

	return rewriteEntries(t, itemID, row, kind, stamp)
}

func checkRefs(t tables, itemID string, row ledgerfixture.Transaction, kind string) error {
	accounts, err := read[ledgerfixture.UserAccount](t, "user_accounts")
	if err != nil {
		return err
	}
	if !has(accounts, func(a ledgerfixture.UserAccount) bool { return a.ID == row.AccountID && a.Currency == row.Currency }) {
		return fmt.Errorf("phonesim: item %s: no account %s in %s", itemID, row.AccountID, row.Currency)
	}
	categories, err := read[ledgerfixture.Category](t, "categories")
	if err != nil {
		return err
	}
	if row.CategoryID == nil || !has(categories, func(c ledgerfixture.Category) bool { return c.ID == *row.CategoryID && c.Kind == kind }) {
		return fmt.Errorf("phonesim: item %s: no %s category for transaction %s", itemID, kind, row.ID)
	}

	return nil
}

func replaceTags(t tables, itemID, txID string, tagIDs []string, stamp string) error {
	tags, err := read[ledgerfixture.Tag](t, "tags")
	if err != nil {
		return err
	}
	links, err := read[ledgerfixture.TransactionTag](t, "transaction_tags")
	if err != nil {
		return err
	}
	kept := links[:0:0]
	for _, link := range links {
		if link.TransactionID != txID {
			kept = append(kept, link)
		}
	}
	for _, id := range tagIDs {
		if !has(tags, func(g ledgerfixture.Tag) bool { return g.ID == id }) {
			return fmt.Errorf("phonesim: item %s: no tag %s", itemID, id)
		}
		kept = append(kept, ledgerfixture.TransactionTag{TransactionID: txID, TagID: id, CreatedAt: stamp})
	}

	return write(t, "transaction_tags", kept, func(l ledgerfixture.TransactionTag) string { return l.TransactionID + "\x00" + l.TagID })
}

// rewriteEntries points the two entries of a transaction at the ledger accounts of its (new)
// account and category, with its (new) amount.
func rewriteEntries(t tables, itemID string, row ledgerfixture.Transaction, kind, stamp string) error {
	debit, credit, err := entryLedgers(t, itemID, row.AccountID, *row.CategoryID, row.Currency, kind, stamp)
	if err != nil {
		return err
	}
	entries, err := read[ledgerfixture.LedgerEntry](t, "ledger_entries")
	if err != nil {
		return err
	}
	for i := range entries {
		if entries[i].TransactionID != row.ID {
			continue
		}
		entries[i].AmountMinor = row.AmountMinor
		if entries[i].LineOrder == 0 {
			entries[i].LedgerAccountID = debit
		} else {
			entries[i].LedgerAccountID = credit
		}
	}

	return write(t, "ledger_entries", entries, func(e ledgerfixture.LedgerEntry) string { return e.ID })
}

// applyDelete removes the transaction with its legs, tags, entries, review reasons and receipt, and
// unlinks refunds that pointed at it. A transaction that is gone is not an error.
func applyDelete(t tables, id string) error {
	if err := remove(t, "transactions", func(r ledgerfixture.Transaction) bool { return r.ID == id }); err != nil {
		return err
	}
	transactions, err := read[ledgerfixture.Transaction](t, "transactions")
	if err != nil {
		return err
	}
	for i := range transactions {
		if transactions[i].LinkedTransactionID != nil && *transactions[i].LinkedTransactionID == id {
			transactions[i].LinkedTransactionID = nil
		}
	}
	if err := write(t, "transactions", transactions, func(r ledgerfixture.Transaction) string { return r.ID }); err != nil {
		return err
	}
	receipts, err := read[ledgerfixture.Receipt](t, "receipts")
	if err != nil {
		return err
	}
	for _, receipt := range receipts {
		if receipt.TransactionID == id {
			if err := deleteLines(t, receipt.ID); err != nil {
				return err
			}
		}
	}
	if err := remove(t, "receipts", func(r ledgerfixture.Receipt) bool { return r.TransactionID == id }); err != nil {
		return err
	}
	if err := remove(t, "transaction_split_legs", func(l ledgerfixture.TransactionSplitLeg) bool { return l.TransactionID == id }); err != nil {
		return err
	}
	if err := remove(t, "transaction_tags", func(l ledgerfixture.TransactionTag) bool { return l.TransactionID == id }); err != nil {
		return err
	}
	if err := remove(t, "ledger_entries", func(e ledgerfixture.LedgerEntry) bool { return e.TransactionID == id }); err != nil {
		return err
	}
	if err := removeIfShipped(t, mirrorschema.TableReportingDates, func(d ledgerfixture.TransactionReportingDate) bool { return d.TransactionID == id }); err != nil {
		return err
	}

	return removeIfShipped(t, mirrorschema.TableReviewReasons, func(r ledgerfixture.TransactionReviewReason) bool { return r.TransactionID == id })
}

// deleteLines removes a receipt's lines and their quantities. The products and texts stay: a reader
// does not ask that a shipped line leads to them.
func deleteLines(t tables, receiptID string) error {
	lines, err := read[ledgerfixture.ReceiptLine](t, "receipt_lines")
	if err != nil {
		return err
	}
	gone := map[string]bool{}
	for _, line := range lines {
		gone[line.ID] = line.ReceiptID == receiptID
	}
	if err := removeIfShipped(t, mirrorschema.TableLineQuantities, func(q ledgerfixture.ReceiptLineQuantity) bool { return gone[q.ReceiptLineID] }); err != nil {
		return err
	}

	return remove(t, "receipt_lines", func(l ledgerfixture.ReceiptLine) bool { return gone[l.ID] })
}

// removeIfShipped is remove for a table that the snapshot's minor may not have.
func removeIfShipped[T any](t tables, name string, drop func(T) bool) error {
	if _, ok := t[name]; !ok {
		return nil
	}

	return remove(t, name, drop)
}

// applyReview dismisses the listed reasons that are still active, and advances the revision when
// it dismissed any. A review answer for a missing transaction is an error here: the real phone
// reports transaction_unavailable, so a test never applies one.
func applyReview(t tables, r *proposal.Review, stamp string) error {
	rows, err := read[ledgerfixture.TransactionReviewReason](t, mirrorschema.TableReviewReasons)
	if err != nil {
		return err
	}
	changed := false
	for i := range rows {
		if rows[i].TransactionID == r.TransactionID && rows[i].Status == mirrorschema.ReviewActive && slices.Contains(r.Dismiss, rows[i].Reason) {
			rows[i].Status, rows[i].UpdatedAt = mirrorschema.ReviewDismissed, stamp
			changed = true
		}
	}
	if !changed {
		return nil
	}
	if err := write(t, mirrorschema.TableReviewReasons, rows, func(x ledgerfixture.TransactionReviewReason) string { return x.TransactionID + "\x00" + x.Reason }); err != nil {
		return err
	}
	transactions, err := read[ledgerfixture.Transaction](t, "transactions")
	if err != nil {
		return err
	}
	for i := range transactions {
		if transactions[i].ID == r.TransactionID {
			transactions[i].SemanticRevision++
			transactions[i].UpdatedAt = stamp
		}
	}

	return write(t, "transactions", transactions, func(x ledgerfixture.Transaction) string { return x.ID })
}
