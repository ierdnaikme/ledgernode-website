package mirrorschema

import (
	"encoding/json"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
)

var testMonths = []string{"2026-07", "2026-08", "2026-09", "2026-10"}

// fixtureDoc is the fixture as a mirror document (a generic map, so tests can break it), with the
// anchors computed by ComputeAnchors.
func fixtureDoc(t *testing.T, minor int) map[string]any {
	t.Helper()
	led, err := ledgerfixture.Build()
	if err != nil {
		t.Fatal(err)
	}
	tables := map[string]any{
		"user_accounts": led.UserAccounts, "categories": led.Categories, "payees": led.Payees,
		"transactions": led.Transactions, "transaction_split_legs": led.TransactionSplitLegs,
		"ledger_accounts": led.LedgerAccounts, "ledger_entries": led.LedgerEntries, "tags": led.Tags,
		"transaction_tags": led.TransactionTags,
	}
	if minor >= 1 {
		tables["receipts"], tables["receipt_lines"], tables["receipt_product_memories"] =
			led.Receipts, led.ReceiptLines, led.ReceiptProductMemories
	}
	doc := map[string]any{
		"base_currency": "EUR", "interface_language": "en", "tables": tables,
		"anchors": map[string]any{"months": testMonths, "account_balances": []any{}, "category_months": []any{}},
	}
	c, err := Parse(marshal(t, doc), minor, SupportedMinor)
	if err != nil {
		t.Fatal(err)
	}
	a := ComputeAnchors(c)
	balances, months := []any{}, []any{}
	for _, b := range a.AccountBalances {
		balances = append(balances, map[string]any{"account_id": b.AccountID, "balance_minor": b.BalanceMinor, "currency": b.Currency})
	}
	for _, m := range a.CategoryMonths {
		months = append(months, map[string]any{"category_id": m.CategoryID, "currency": m.Currency, "month": m.Month, "net_minor": m.NetMinor})
	}
	doc["anchors"] = map[string]any{"months": testMonths, "account_balances": balances, "category_months": months}

	return doc
}

func marshal(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}

	return b
}

// roundTrip turns a document into generic JSON values, so a test can edit rows by index.
func roundTrip(t *testing.T, doc map[string]any) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(marshal(t, doc), &out); err != nil {
		t.Fatal(err)
	}

	return out
}

func rows(doc map[string]any, table string) []any {
	return doc["tables"].(map[string]any)[table].([]any)
}
