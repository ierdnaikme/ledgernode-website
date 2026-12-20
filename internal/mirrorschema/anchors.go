package mirrorschema

import (
	"sort"
)

// ComputeAnchors recomputes the anchors from the rows with plain loops, for the months the content
// ships. It is independent of the SQL the browser uses. The content must hold the 1.0 tables.
func ComputeAnchors(c *Content) Anchors {
	col := func(table, name string) int {
		t, _ := TableByName(table)

		return t.Index(name)
	}
	months := append([]string(nil), c.Anchors.Months...)
	inMonths := map[string]bool{}
	for _, m := range months {
		inMonths[m] = true
	}

	type ledger struct {
		kind, currency, userAccount, category string
	}
	ledgers := map[string]ledger{}
	laID, laKind, laCur := col("ledger_accounts", "id"), col("ledger_accounts", "kind"), col("ledger_accounts", "currency")
	laUser, laCat := col("ledger_accounts", "user_account_id"), col("ledger_accounts", "category_id")
	for _, r := range c.Tables["ledger_accounts"] {
		l := ledger{kind: r[laKind].(string), currency: r[laCur].(string)}
		if s, ok := r[laUser].(string); ok {
			l.userAccount = s
		}
		if s, ok := r[laCat].(string); ok {
			l.category = s
		}
		ledgers[r[laID].(string)] = l
	}
	txMonth := map[string]string{}
	tID, tDate := col("transactions", "id"), col("transactions", "transaction_date")
	for _, r := range c.Tables["transactions"] {
		txMonth[r[tID].(string)] = r[tDate].(string)[:7]
	}

	balance := map[string]int64{} // by user account id
	type key struct{ category, currency, month string }
	net := map[key]int64{}
	seen := map[key]bool{}
	eTx, eLedger := col("ledger_entries", "transaction_id"), col("ledger_entries", "ledger_account_id")
	eSide, eAmount := col("ledger_entries", "side"), col("ledger_entries", "amount_minor")
	for _, r := range c.Tables["ledger_entries"] {
		l := ledgers[r[eLedger].(string)]
		amount := r[eAmount].(int64)
		debit := r[eSide].(string) == "debit"
		signed := amount
		if !debit {
			signed = -amount
		}
		switch l.kind {
		case "user_account":
			balance[l.userAccount] += signed
		case "expense_category", "income_category":
			month := txMonth[r[eTx].(string)]
			if !inMonths[month] {
				continue
			}
			k := key{l.category, l.currency, month}
			seen[k] = true
			if l.kind == "income_category" {
				signed = -signed
			}
			net[k] += signed
		}
	}

	out := Anchors{Months: months}
	uID, uCur := col("user_accounts", "id"), col("user_accounts", "currency")
	for _, r := range c.Tables["user_accounts"] {
		id := r[uID].(string)
		out.AccountBalances = append(out.AccountBalances, AccountBalance{id, balance[id], r[uCur].(string)})
	}
	sort.Slice(out.AccountBalances, func(i, j int) bool { return out.AccountBalances[i].AccountID < out.AccountBalances[j].AccountID })
	for k := range seen {
		out.CategoryMonths = append(out.CategoryMonths, CategoryMonth{k.category, k.currency, k.month, net[k]})
	}
	sort.Slice(out.CategoryMonths, func(i, j int) bool {
		a, b := out.CategoryMonths[i], out.CategoryMonths[j]
		if a.CategoryID != b.CategoryID {
			return a.CategoryID < b.CategoryID
		}
		if a.Currency != b.Currency {
			return a.Currency < b.Currency
		}

		return a.Month < b.Month
	})

	return out
}

// Mismatch is one anchor that differs. Kind is "account" or "category". For an account, Subject is
// the account ID; for a category, the category ID and Month are set.
type Mismatch struct {
	Kind     string
	Subject  string
	Currency string
	Month    string
}

// CompareAnchors compares the shipped rows with the recomputed ones as sets. Every missing, extra or
// different row is a mismatch. The result is sorted, so it is deterministic.
func CompareAnchors(shipped, computed Anchors) []Mismatch {
	var out []Mismatch
	sa := map[string]AccountBalance{}
	for _, r := range shipped.AccountBalances {
		sa[r.AccountID] = r
	}
	ca := map[string]AccountBalance{}
	for _, r := range computed.AccountBalances {
		ca[r.AccountID] = r
	}
	for id, r := range sa {
		if c, ok := ca[id]; !ok || c != r {
			out = append(out, Mismatch{Kind: "account", Subject: id, Currency: r.Currency})
		}
	}
	for id, r := range ca {
		if _, ok := sa[id]; !ok {
			out = append(out, Mismatch{Kind: "account", Subject: id, Currency: r.Currency})
		}
	}
	type key struct{ category, currency, month string }
	sc := map[key]CategoryMonth{}
	for _, r := range shipped.CategoryMonths {
		sc[key{r.CategoryID, r.Currency, r.Month}] = r
	}
	cc := map[key]CategoryMonth{}
	for _, r := range computed.CategoryMonths {
		cc[key{r.CategoryID, r.Currency, r.Month}] = r
	}
	for k, r := range sc {
		if c, ok := cc[k]; !ok || c != r {
			out = append(out, Mismatch{"category", k.category, k.currency, k.month})
		}
	}
	for k := range cc {
		if _, ok := sc[k]; !ok {
			out = append(out, Mismatch{"category", k.category, k.currency, k.month})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Kind != b.Kind {
			return a.Kind < b.Kind
		}
		if a.Subject != b.Subject {
			return a.Subject < b.Subject
		}
		if a.Currency != b.Currency {
			return a.Currency < b.Currency
		}

		return a.Month < b.Month
	})

	return out
}
