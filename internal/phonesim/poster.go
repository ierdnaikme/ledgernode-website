package phonesim

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

// This file is test code that stands in for the phone's save path when a proposal is applied: it
// adds the rows a manual entry writes to the mirror tables, so that a browser sees the new
// transaction in the snapshot that carries its result. It supports a simple expense or income only
// (one category, no split). The posting rules are docs/data-model.md of ledgernode, "Posting
// Rules", Expense and Income:
//
//	expense: Dr expense category / C  A   (line_order 0)    income: Dr user account / C      A
//	         Cr user account / C      A   (line_order 1)            Cr income category / C    A
//
// A split, a transfer or a refund is recorded as applied without a transaction: the result keeps
// transaction_id null and no row is added (the real phone supports them; the simulator does not
// need to).

// Simple reports whether the simulator can post a proposal.
func Simple(p *proposal.Proposal) bool {
	if p == nil || p.Transaction == nil {
		return false
	}
	tx := p.Transaction

	return (tx.Type == proposal.TypeExpense || tx.Type == proposal.TypeIncome) && len(tx.SplitLegs) == 0 && tx.CategoryID != nil
}

// rowKey makes a deterministic upper-case, version 4 UUID, the style of the mirror's row keys
// (Swift's uuidString).
func rowKey(kind, key string) string {
	sum := sha256.Sum256([]byte("ln-web phonesim|" + kind + "|" + key))
	b := sum[:16]
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80

	return strings.ToUpper(fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]))
}

// TransactionID is the row key the simulator gives the transaction of an applied item.
func TransactionID(itemID string) string { return rowKey("transaction", itemID) }

// tables holds the mirror tables of a document as raw JSON, so untouched tables keep their bytes.
type tables map[string]json.RawMessage

func read[T any](t tables, name string) ([]T, error) {
	var rows []T
	if raw, ok := t[name]; ok {
		if err := json.Unmarshal(raw, &rows); err != nil {
			return nil, fmt.Errorf("phonesim: table %s: %w", name, err)
		}
	}

	return rows, nil
}

func write[T any](t tables, name string, rows []T, key func(T) string) error {
	sort.SliceStable(rows, func(i, j int) bool { return key(rows[i]) < key(rows[j]) })
	if rows == nil {
		rows = []T{}
	}
	raw, err := json.Marshal(rows)
	if err != nil {
		return err
	}
	t[name] = raw

	return nil
}

// post adds the rows of one applied proposal. A transaction that is already in the table (the base
// content was published with it) is left alone. Unknown accounts, categories, payees or tags are an
// error: the rows would break the mirror's foreign keys.
func post(t tables, itemID string, p *proposal.Proposal, decidedAt time.Time) error {
	tx := p.Transaction
	stamp := decidedAt.UTC().Format(time.RFC3339)
	txID := TransactionID(itemID)
	transactions, err := read[ledgerfixture.Transaction](t, "transactions")
	if err != nil {
		return err
	}
	for _, existing := range transactions {
		if existing.ID == txID {
			return nil
		}
	}
	accounts, err := read[ledgerfixture.UserAccount](t, "user_accounts")
	if err != nil {
		return err
	}
	if !has(accounts, func(a ledgerfixture.UserAccount) bool { return a.ID == tx.AccountID && a.Currency == tx.Currency }) {
		return fmt.Errorf("phonesim: item %s: no account %s in %s", itemID, tx.AccountID, tx.Currency)
	}
	categories, err := read[ledgerfixture.Category](t, "categories")
	if err != nil {
		return err
	}
	kind := "expense"
	if tx.Type == proposal.TypeIncome {
		kind = "income"
	}
	if !has(categories, func(c ledgerfixture.Category) bool { return c.ID == *tx.CategoryID && c.Kind == kind }) {
		return fmt.Errorf("phonesim: item %s: no %s category %s", itemID, kind, *tx.CategoryID)
	}

	payeeID, err := resolvePayee(t, tx, stamp, itemID)
	if err != nil {
		return err
	}
	row := ledgerfixture.Transaction{
		ID: txID, Type: tx.Type, TransactionDate: tx.TransactionDate, AmountMinor: tx.AmountMinor, Currency: tx.Currency,
		AccountID: tx.AccountID, CategoryID: tx.CategoryID, PayeeID: payeeID, Note: tx.Note, Source: "manual",
		CreatedAt: stamp, UpdatedAt: stamp,
	}
	transactions = append(transactions, row)
	if err := write(t, "transactions", transactions, func(r ledgerfixture.Transaction) string { return r.ID }); err != nil {
		return err
	}
	if err := postTags(t, itemID, tx, txID, stamp); err != nil {
		return err
	}

	return postEntries(t, itemID, tx, txID, kind, stamp)
}

func has[T any](rows []T, match func(T) bool) bool {
	for _, row := range rows {
		if match(row) {
			return true
		}
	}

	return false
}

// resolvePayee returns the payee ID of the proposal: the given one (it must exist), or the active
// payee with the same normalized name, or a new payee row.
func resolvePayee(t tables, tx *proposal.Transaction, stamp, itemID string) (*string, error) {
	payees, err := read[ledgerfixture.Payee](t, "payees")
	if err != nil {
		return nil, err
	}
	switch {
	case tx.PayeeID != nil:
		if !has(payees, func(p ledgerfixture.Payee) bool { return p.ID == *tx.PayeeID }) {
			return nil, fmt.Errorf("phonesim: item %s: no payee %s", itemID, *tx.PayeeID)
		}

		return tx.PayeeID, nil
	case tx.PayeeName == nil:
		return nil, nil //nolint:nilnil // no payee is a valid answer
	}
	normalized := strings.ToLower(strings.TrimSpace(*tx.PayeeName))
	for _, p := range payees {
		if p.DeletedAt == nil && p.NormalizedName == normalized {
			id := p.ID

			return &id, nil
		}
	}
	id := rowKey("payee", itemID)
	payees = append(payees, ledgerfixture.Payee{
		ID: id, Name: strings.TrimSpace(*tx.PayeeName), NormalizedName: normalized, CreatedAt: stamp, UpdatedAt: stamp,
	})

	return &id, write(t, "payees", payees, func(p ledgerfixture.Payee) string { return p.ID })
}

func postTags(t tables, itemID string, tx *proposal.Transaction, txID, stamp string) error {
	if len(tx.TagIDs) == 0 {
		return nil
	}
	tags, err := read[ledgerfixture.Tag](t, "tags")
	if err != nil {
		return err
	}
	links, err := read[ledgerfixture.TransactionTag](t, "transaction_tags")
	if err != nil {
		return err
	}
	for _, id := range tx.TagIDs {
		if !has(tags, func(g ledgerfixture.Tag) bool { return g.ID == id }) {
			return fmt.Errorf("phonesim: item %s: no tag %s", itemID, id)
		}
		links = append(links, ledgerfixture.TransactionTag{TransactionID: txID, TagID: id, CreatedAt: stamp})
	}

	return write(t, "transaction_tags", links, func(l ledgerfixture.TransactionTag) string { return l.TransactionID + "\x00" + l.TagID })
}

// postEntries adds the two ledger entries of a new transaction.
func postEntries(t tables, itemID string, tx *proposal.Transaction, txID, kind, stamp string) error {
	debit, credit, err := entryLedgers(t, itemID, tx.AccountID, *tx.CategoryID, tx.Currency, kind, stamp)
	if err != nil {
		return err
	}
	entries, err := read[ledgerfixture.LedgerEntry](t, "ledger_entries")
	if err != nil {
		return err
	}
	entries = append(entries,
		ledgerfixture.LedgerEntry{ID: rowKey("entry 0", itemID), TransactionID: txID, LedgerAccountID: debit, Side: "debit", AmountMinor: tx.AmountMinor, LineOrder: 0, CreatedAt: stamp},
		ledgerfixture.LedgerEntry{ID: rowKey("entry 1", itemID), TransactionID: txID, LedgerAccountID: credit, Side: "credit", AmountMinor: tx.AmountMinor, LineOrder: 1, CreatedAt: stamp},
	)

	return write(t, "ledger_entries", entries, func(e ledgerfixture.LedgerEntry) string { return e.ID })
}

// entryLedgers returns the ledger accounts that take the debit and the credit of a simple expense
// or income, and adds the category's ledger account when this (category, currency) pair has none
// yet ("created lazily", docs/data-model.md, ledger_accounts).
func entryLedgers(t tables, itemID, accountID, categoryID, currency, kind, stamp string) (debit, credit string, err error) {
	ledgers, err := read[ledgerfixture.LedgerAccount](t, "ledger_accounts")
	if err != nil {
		return "", "", err
	}
	var userLedger, categoryLedger string
	for _, l := range ledgers {
		switch {
		case l.Kind == "user_account" && l.UserAccountID != nil && *l.UserAccountID == accountID:
			userLedger = l.ID
		case l.Kind == kind+"_category" && l.CategoryID != nil && *l.CategoryID == categoryID && l.Currency == currency:
			categoryLedger = l.ID
		}
	}
	if userLedger == "" {
		return "", "", fmt.Errorf("phonesim: item %s: account %s has no ledger account", itemID, accountID)
	}
	if categoryLedger == "" {
		categoryLedger = rowKey("ledger account", itemID)
		category := categoryID
		ledgers = append(ledgers, ledgerfixture.LedgerAccount{
			ID: categoryLedger, Kind: kind + "_category", Currency: currency, CategoryID: &category, CreatedAt: stamp,
		})
		if err := write(t, "ledger_accounts", ledgers, func(l ledgerfixture.LedgerAccount) string { return l.ID }); err != nil {
			return "", "", err
		}
	}
	if kind == "income" {
		return userLedger, categoryLedger, nil
	}

	return categoryLedger, userLedger, nil
}
