package ledgerfixture

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// ddlColumns lists each table's columns in DDL order, copied from the Swift schema through
// web/src/mirror/schema.ts, without transactions.source_text (the mirror leaves it out).
var ddlColumns = map[string][]string{
	"user_accounts": {
		"id", "name", "normalized_name", "type", "currency", "opening_balance_minor", "opened_on",
		"balance_start_date", "is_default", "credit_balance_style", "is_archived", "created_at", "updated_at",
	},
	"categories": {
		"id", "name", "normalized_name", "kind", "description", "system_role", "icon_name", "tint_name",
		"is_archived", "created_at", "updated_at",
	},
	"payees": {"id", "name", "normalized_name", "deleted_at", "merged_into_payee_id", "created_at", "updated_at"},
	"transactions": {
		"id", "type", "transaction_date", "amount_minor", "currency", "account_id", "to_account_id",
		"to_amount_minor", "to_currency", "category_id", "payee_id", "note", "target_balance_minor",
		"linked_transaction_id", "source", "created_at", "updated_at", "semantic_revision",
	},
	"transaction_split_legs": {"id", "transaction_id", "category_id", "amount_minor", "note", "line_order", "created_at"},
	"ledger_accounts":        {"id", "kind", "currency", "user_account_id", "category_id", "created_at"},
	"ledger_entries":         {"id", "transaction_id", "ledger_account_id", "side", "amount_minor", "line_order", "created_at"},
	"tags":                   {"id", "name", "normalized_name", "is_archived", "created_at", "updated_at"},
	"transaction_tags":       {"transaction_id", "tag_id", "created_at"},
	"receipts": {
		"id", "transaction_id", "currency", "receipt_date", "lines_total_minor", "paid_another_way_minor",
		"paid_another_way_coverage", "applied_amount_minor", "parser_version", "created_at", "updated_at",
	},
	"receipt_lines": {
		"id", "receipt_id", "line_order", "description", "normalized_key", "gross_minor", "discount_minor",
		"net_minor", "product_type", "category_id",
	},
	"receipt_product_memories": {
		"normalized_key", "display_text", "product_type", "category_override_id", "confirmed_count", "updated_at",
	},
	"transaction_review_reasons": {"transaction_id", "reason", "status", "created_at", "updated_at"},
}

func tables(l *Ledger) map[string]any {
	return map[string]any{
		"user_accounts": l.UserAccounts, "categories": l.Categories, "payees": l.Payees,
		"transactions": l.Transactions, "transaction_split_legs": l.TransactionSplitLegs,
		"ledger_accounts": l.LedgerAccounts, "ledger_entries": l.LedgerEntries, "tags": l.Tags,
		"transaction_tags": l.TransactionTags, "receipts": l.Receipts, "receipt_lines": l.ReceiptLines,
		"receipt_product_memories":   l.ReceiptProductMemories,
		"transaction_review_reasons": l.TransactionReviewReasons,
	}
}

func TestRowsMarshalToExactlyTheDDLColumns(t *testing.T) {
	l, err := Build()
	if err != nil {
		t.Fatal(err)
	}
	for name, rows := range tables(l) {
		raw, err := json.Marshal(rows)
		if err != nil {
			t.Fatal(err)
		}
		var decoded []map[string]json.RawMessage
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if len(decoded) == 0 {
			t.Errorf("%s has no rows", name)
			continue
		}
		want := ddlColumns[name]
		for i, row := range decoded {
			if len(row) != len(want) {
				t.Fatalf("%s row %d has %d members, want %d", name, i, len(row), len(want))
			}
			for _, c := range want {
				if _, ok := row[c]; !ok {
					t.Fatalf("%s row %d lacks column %s", name, i, c)
				}
			}
		}
		// The struct fields are in DDL order too.
		typ := reflect.TypeOf(rows).Elem()
		for i, c := range want {
			if tag := strings.Split(typ.Field(i).Tag.Get("json"), ",")[0]; tag != c {
				t.Errorf("%s field %d is %q, want %q", name, i, tag, c)
			}
		}
	}
}

func TestNullableColumnsAreNullNotZero(t *testing.T) {
	l, err := Build()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(l.Transactions)
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	if err := json.Unmarshal(raw, &rows); err != nil {
		t.Fatal(err)
	}
	nulls, transfers := 0, 0
	for _, r := range rows {
		if r["note"] == nil {
			nulls++
		}
		if r["type"] == "transfer" {
			transfers++
			if r["to_account_id"] == nil || r["to_amount_minor"] == nil || r["to_currency"] == nil {
				t.Errorf("transfer without a destination: %v", r)
			}
		} else if r["to_account_id"] != nil || r["to_amount_minor"] != nil {
			t.Errorf("non-transfer with a destination: %v", r)
		}
		if r["semantic_revision"] != float64(0) {
			t.Errorf("semantic_revision %v", r["semantic_revision"])
		}
	}
	if nulls == 0 || transfers != 1 {
		t.Errorf("notes null %d, transfers %d", nulls, transfers)
	}
}

func TestFlagEncodesAsInteger(t *testing.T) {
	l, err := Build()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(l.UserAccounts[0])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"is_default":1`) || !strings.Contains(string(raw), `"is_archived":0`) {
		t.Errorf("flags not 0/1: %s", raw)
	}
	var f Flag
	for _, bad := range []string{"true", "2", `"1"`, "null"} {
		if err := json.Unmarshal([]byte(bad), &f); err == nil && bad != "null" {
			t.Errorf("Flag accepted %s", bad)
		}
	}
}

func TestBuildIsDeterministicAndFilled(t *testing.T) {
	a, err := Build()
	if err != nil {
		t.Fatal(err)
	}
	b, err := Build()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(a, b) {
		t.Error("two builds differ")
	}
	counts := map[string]int{}
	for name, rows := range tables(a) {
		counts[name] = reflect.ValueOf(rows).Len()
	}
	want := map[string]int{
		"user_accounts": 3, "categories": 8, "payees": 12, "transactions": 215, "transaction_split_legs": 4,
		"ledger_accounts": 16, "ledger_entries": 432, "tags": 2, "transaction_tags": 5, "receipts": 1,
		"receipt_lines": 3, "receipt_product_memories": 3, "transaction_review_reasons": 5,
	}
	if !reflect.DeepEqual(counts, want) {
		t.Errorf("row counts %v, want %v", counts, want)
	}
	if a.BaseCurrency != "EUR" {
		t.Errorf("base currency %q", a.BaseCurrency)
	}
}
