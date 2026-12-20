package main

import (
	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
)

// smallLedger is the base of the rejection cases: one account, two categories, one payee, one
// expense with two entries. Its content is a few kilobytes.
func smallLedger() *ledgerfixture.Ledger {
	const stamp = "2026-10-05T10:00:00Z"
	account, groceries, dining := mid("small", "account"), mid("small", "groceries"), mid("small", "dining")
	payee, tx := mid("small", "payee"), mid("small", "tx")
	userLedger, groceriesLedger := mid("small", "ledger-user"), mid("small", "ledger-groceries")

	return &ledgerfixture.Ledger{
		BaseCurrency: "EUR",
		UserAccounts: []ledgerfixture.UserAccount{{
			ID: account, Name: "Current account", NormalizedName: "current account", Type: "checking", Currency: "EUR",
			OpeningBalanceMinor: 100000, OpenedOn: "2026-01-01", BalanceStartDate: "2026-01-01", IsDefault: true,
			CreditBalanceStyle: "owed", CreatedAt: stamp, UpdatedAt: stamp,
		}},
		Categories: []ledgerfixture.Category{
			{ID: groceries, Name: "Groceries", NormalizedName: "groceries", Kind: "expense", Description: ptr("Food for home"), IconName: ptr("cart.fill"), TintName: ptr("green"), CreatedAt: stamp, UpdatedAt: stamp},
			{ID: dining, Name: "Dining out", NormalizedName: "dining out", Kind: "expense", CreatedAt: stamp, UpdatedAt: stamp},
		},
		Payees: []ledgerfixture.Payee{{ID: payee, Name: "Corner Shop", NormalizedName: "corner shop", CreatedAt: stamp, UpdatedAt: stamp}},
		Transactions: []ledgerfixture.Transaction{{
			ID: tx, Type: "expense", TransactionDate: "2026-10-05", AmountMinor: 1000, Currency: "EUR", AccountID: account,
			CategoryID: &groceries, PayeeID: &payee, Source: "manual", CreatedAt: stamp, UpdatedAt: stamp,
		}},
		LedgerAccounts: []ledgerfixture.LedgerAccount{
			{ID: userLedger, Kind: "user_account", Currency: "EUR", UserAccountID: &account, CreatedAt: stamp},
			{ID: groceriesLedger, Kind: "expense_category", Currency: "EUR", CategoryID: &groceries, CreatedAt: stamp},
		},
		LedgerEntries: []ledgerfixture.LedgerEntry{
			{ID: mid("small", "entry-0"), TransactionID: tx, LedgerAccountID: groceriesLedger, Side: "debit", AmountMinor: 1000, LineOrder: 0, CreatedAt: stamp},
			{ID: mid("small", "entry-1"), TransactionID: tx, LedgerAccountID: userLedger, Side: "credit", AmountMinor: 1000, LineOrder: 1, CreatedAt: stamp},
		},
	}
}

func buildSmall() (*mirrorFile, error) {
	tables, selection := project(smallLedger(), 0)
	content, err := document(tables, 0)
	if err != nil {
		return nil, err
	}

	return &mirrorFile{
		Description: "The small base content of the rejection cases (not a file of its own).", Minor: 0,
		RowCounts: rowCounts(tables), Selection: selection, Content: content, bytes: content,
	}, nil
}
