package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
)

var months = []string{"2026-07", "2026-08", "2026-09", "2026-10"}

// mid makes a deterministic, upper-case UUID-formatted row key, like Swift's uuidString.
func mid(kind, key string) string {
	sum := sha256.Sum256([]byte("ln-web mirror vector|" + kind + "|" + key))
	b := sum[:16]
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80

	return strings.ToUpper(fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]))
}

func ptr[T any](v T) *T { return &v }

// dropInfo says what a selection rule removed.
type dropInfo struct {
	InLedger int `json:"in_ledger"`
	Shipped  int `json:"shipped"`
	Dropped  int `json:"dropped"`
}

// mirrorFile is the shape of mirror-1.0.json and mirror-1.1.json.
type mirrorFile struct {
	Description string              `json:"description"`
	Minor       int                 `json:"mirror_schema_minor"`
	RowCounts   map[string]int      `json:"row_counts"`
	Selection   map[string]dropInfo `json:"selection"`
	Content     json.RawMessage     `json:"content"`

	bytes []byte
}

type mirrors struct {
	v10, v11, v12, v13, v15 *mirrorFile
	small                   *mirrorFile
}

// sortBy orders rows by the UTF-8 bytes of a key, which is Go's string order.
func sortBy[T any](rows []T, key func(T) string) {
	sort.SliceStable(rows, func(i, j int) bool { return key(rows[i]) < key(rows[j]) })
}

// withMirrorCases adds what the Phase 0 ledger lacks and the selection rules need to show:
// an unreferenced payee, a chain of merged payees, an unreferenced product memory and non-ASCII
// text. It changes a copy, because the backup fixture must stay byte for byte as it is.
func withMirrorCases(led *ledgerfixture.Ledger) {
	const stamp = ledgerfixture.StaticStamp
	payee := func(key, name string, deleted bool, into *string) ledgerfixture.Payee {
		p := ledgerfixture.Payee{
			ID: mid("payee", key), Name: name, NormalizedName: strings.ToLower(name), MergedIntoPayeeID: into,
			CreatedAt: stamp, UpdatedAt: stamp,
		}
		if deleted {
			p.DeletedAt = ptr("2026-02-01T09:00:00Z")
		}

		return p
	}
	z := payee("merge-target", "Boulangerie Saint-Éloi (à emporter)", false, nil)
	y := payee("merge-middle", "Bakery Middle Name", true, &z.ID)
	x := payee("merge-source", "Old Bakery Name", true, &y.ID)
	unused := payee("unused", "Unused Corner Shop", false, nil)
	led.Payees = append(led.Payees, z, y, x, unused)

	var dining, groceries string
	for _, c := range led.Categories {
		switch c.Name {
		case "Dining out":
			dining = c.ID
		case "Groceries":
			groceries = c.ID
		}
	}
	repointed, noted := false, false
	for i := range led.Transactions {
		tx := &led.Transactions[i]
		if !repointed && tx.Type == "expense" && tx.CategoryID != nil && *tx.CategoryID == dining {
			tx.PayeeID = &x.ID // a transaction on the head of the merge chain
			repointed = true
		}
		if !noted && tx.Type == "expense" && tx.CategoryID != nil && *tx.CategoryID == groceries && tx.Note == nil {
			tx.Note = ptr("Crème brûlée – anniversaire")
			noted = true
		}
	}
	led.ReceiptProductMemories = append(led.ReceiptProductMemories, ledgerfixture.ReceiptProductMemory{
		NormalizedKey: "unreferenced product", DisplayText: "Unreferenced product", ProductType: "other",
		ConfirmedCount: 2, UpdatedAt: stamp,
	})
}

// shippedPayees applies the payee rule: payees that transactions reference, plus, repeatedly, the
// payees their merged_into_payee_id points to.
func shippedPayees(led *ledgerfixture.Ledger) []ledgerfixture.Payee {
	byID := map[string]ledgerfixture.Payee{}
	for _, p := range led.Payees {
		byID[p.ID] = p
	}
	keep := map[string]bool{}
	for _, t := range led.Transactions {
		for id := t.PayeeID; id != nil && !keep[*id]; id = byID[*id].MergedIntoPayeeID {
			keep[*id] = true
		}
	}
	var out []ledgerfixture.Payee
	for _, p := range led.Payees {
		if keep[p.ID] {
			out = append(out, p)
		}
	}

	return out
}

// shippedMemories applies the product memory rule: only keys that a shipped receipt line uses.
func shippedMemories(led *ledgerfixture.Ledger) []ledgerfixture.ReceiptProductMemory {
	used := map[string]bool{}
	for _, l := range led.ReceiptLines {
		used[l.NormalizedKey] = true
	}
	out := []ledgerfixture.ReceiptProductMemory{}
	for _, m := range led.ReceiptProductMemories {
		if used[m.NormalizedKey] {
			out = append(out, m)
		}
	}

	return out
}

func nonNil[T any](rows []T) []T {
	if rows == nil {
		return []T{}
	}

	return rows
}

// project builds the mirror tables of a minor from a ledger: selection rules applied, rows in the
// spec's order, no nil slices.
func project(led *ledgerfixture.Ledger, minor int) (map[string]any, map[string]dropInfo) {
	payees := shippedPayees(led)
	memories := shippedMemories(led)
	sortBy(payees, func(r ledgerfixture.Payee) string { return r.ID })
	sortBy(memories, func(r ledgerfixture.ReceiptProductMemory) string { return r.NormalizedKey })
	accounts := append([]ledgerfixture.UserAccount(nil), led.UserAccounts...)
	sortBy(accounts, func(r ledgerfixture.UserAccount) string { return r.ID })
	categories := append([]ledgerfixture.Category(nil), led.Categories...)
	sortBy(categories, func(r ledgerfixture.Category) string { return r.ID })
	txs := append([]ledgerfixture.Transaction(nil), led.Transactions...)
	sortBy(txs, func(r ledgerfixture.Transaction) string { return r.ID })
	legs := append([]ledgerfixture.TransactionSplitLeg(nil), led.TransactionSplitLegs...)
	sortBy(legs, func(r ledgerfixture.TransactionSplitLeg) string { return r.ID })
	las := append([]ledgerfixture.LedgerAccount(nil), led.LedgerAccounts...)
	sortBy(las, func(r ledgerfixture.LedgerAccount) string { return r.ID })
	entries := append([]ledgerfixture.LedgerEntry(nil), led.LedgerEntries...)
	sortBy(entries, func(r ledgerfixture.LedgerEntry) string { return r.ID })
	tags := append([]ledgerfixture.Tag(nil), led.Tags...)
	sortBy(tags, func(r ledgerfixture.Tag) string { return r.ID })
	txTags := append([]ledgerfixture.TransactionTag(nil), led.TransactionTags...)
	sortBy(txTags, func(r ledgerfixture.TransactionTag) string { return r.TransactionID + "\x00" + r.TagID })

	tables := map[string]any{
		"user_accounts": nonNil(accounts), "categories": nonNil(categories), "payees": nonNil(payees),
		"transactions": nonNil(txs), "transaction_split_legs": nonNil(legs), "ledger_accounts": nonNil(las),
		"ledger_entries": nonNil(entries), "tags": nonNil(tags), "transaction_tags": nonNil(txTags),
	}
	selection := map[string]dropInfo{
		"payees": {len(led.Payees), len(payees), len(led.Payees) - len(payees)},
	}
	if minor >= 1 {
		receipts := append([]ledgerfixture.Receipt(nil), led.Receipts...)
		sortBy(receipts, func(r ledgerfixture.Receipt) string { return r.ID })
		lines := append([]ledgerfixture.ReceiptLine(nil), led.ReceiptLines...)
		sortBy(lines, func(r ledgerfixture.ReceiptLine) string { return r.ID })
		tables["receipts"], tables["receipt_lines"], tables["receipt_product_memories"] = nonNil(receipts), nonNil(lines), nonNil(memories)
		selection["receipt_product_memories"] = dropInfo{len(led.ReceiptProductMemories), len(memories), len(led.ReceiptProductMemories) - len(memories)}
	}

	return tables, selection
}

// document assembles the content, computes the anchors with mirrorschema and checks that the
// result parses, loads and agrees with its own anchors. It returns compact JSON.
func document(tables map[string]any, minor int) ([]byte, error) {
	doc := map[string]any{
		"base_currency": "EUR", "interface_language": "en", "tables": tables,
		"anchors": map[string]any{"months": months, "account_balances": []any{}, "category_months": []any{}},
	}
	first, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	c, err := mirrorschema.Parse(first, minor, mirrorschema.SupportedMinor)
	if err != nil {
		return nil, err
	}
	a := mirrorschema.ComputeAnchors(c)
	balances, cats := []any{}, []any{}
	for _, b := range a.AccountBalances {
		balances = append(balances, map[string]any{"account_id": b.AccountID, "balance_minor": b.BalanceMinor, "currency": b.Currency})
	}
	for _, m := range a.CategoryMonths {
		cats = append(cats, map[string]any{"category_id": m.CategoryID, "currency": m.Currency, "month": m.Month, "net_minor": m.NetMinor})
	}
	doc["anchors"] = map[string]any{"months": months, "account_balances": balances, "category_months": cats}
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	c, err = mirrorschema.Parse(out, minor, mirrorschema.SupportedMinor)
	if err != nil {
		return nil, err
	}
	if err := mirrorschema.Load(c); err != nil {
		return nil, err
	}
	if m := mirrorschema.CompareAnchors(c.Anchors, mirrorschema.ComputeAnchors(c)); len(m) != 0 {
		return nil, fmt.Errorf("anchors disagree: %v", m)
	}

	return out, nil
}

func rowCounts(tables map[string]any) map[string]int {
	counts := map[string]int{}
	for name, rows := range tables {
		b, _ := json.Marshal(rows)
		var arr []json.RawMessage
		_ = json.Unmarshal(b, &arr)
		counts[name] = len(arr)
	}

	return counts
}

func buildMirrors() (*mirrors, error) {
	led, err := ledgerfixture.Build()
	if err != nil {
		return nil, err
	}
	withMirrorCases(led)
	m := &mirrors{}
	for _, minor := range []int{0, 1} {
		tables, selection := project(led, minor)
		content, err := document(tables, minor)
		if err != nil {
			return nil, fmt.Errorf("minor %d: %w", minor, err)
		}
		f := &mirrorFile{
			Minor: minor, RowCounts: rowCounts(tables), Selection: selection, Content: content, bytes: content,
		}
		if minor == 0 {
			f.Description = "Mirror content, schema 1.0, built from internal/ledgerfixture with the selection rules, rows in primary key order, interface_language en and months 2026-07 to 2026-10. content is the object a reader loads. selection says what the payee rule dropped."
			m.v10 = f
		} else {
			f.Description = "Mirror content, schema 1.1: the 1.0 tables plus receipts, receipt_lines and receipt_product_memories. selection says what the payee and product memory rules dropped."
			m.v11 = f
		}
	}
	m.small, err = buildSmall()

	return m, err
}
