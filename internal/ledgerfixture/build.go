// Package ledgerfixture builds the synthetic ledger that ln-web uses as test data: three accounts
// in two currencies, 26 months of transactions, one split, one refund and one receipt. It holds Go
// structs for the rows of every core table, named after the SQLite columns. The mirror vectors
// (internal/cmd/vectorgen) project this ledger into the mirror format.
package ledgerfixture

import (
	"crypto/sha256"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"time"
)

// Everything here is deterministic: fixed dates, a fixed-seed generator, and IDs derived from
// stable keys. Nothing reads the clock.

const (
	firstMonthYear = 2024
	firstMonth     = time.September
	monthCount     = 26 // 2024-09 .. 2026-10, spanning the 2025 and 2026 year boundaries

	// StaticStamp is the created_at and updated_at of every row that has no transaction of its own.
	StaticStamp = "2024-09-01T08:00:00Z"
	staticStamp = StaticStamp
)

// splitmix64 is a tiny fixed generator so output never depends on a Go release.
type splitmix64 struct{ state uint64 }

func (r *splitmix64) next() uint64 {
	r.state += 0x9e3779b97f4a7c15
	z := r.state
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}

// intn returns a value in [0, n).
func (r *splitmix64) intn(n int) int { return int(r.next() % uint64(n)) } //nolint:gosec // small n

// uuid returns a deterministic, UUID-formatted (version 4 layout, upper case like Swift's
// UUID().uuidString) identifier for a kind and a stable key.
func uuid(kind, key string) string {
	sum := sha256.Sum256([]byte("ln-web fixture|" + kind + "|" + key))
	b := sum[:16]
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return strings.ToUpper(fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]))
}

func ptr[T any](v T) *T { return &v }

type catRef struct {
	id   string
	kind string // expense or income
}

type txSpec struct {
	key      string
	typ      string
	date     string
	amount   int64
	currency string
	account  string // account key
	toAcct   string
	toAmount int64
	category string // category key; empty for splits and non-category types
	legs     []legSpec
	payee    string // payee key
	note     string
	linked   string // tx key of the expense a refund reverses
	tags     []string
}

type legSpec struct {
	category string
	amount   int64
	note     string
}

type builder struct {
	led        Ledger
	accountIDs map[string]string
	accountCur map[string]string
	cats       map[string]catRef
	payeeIDs   map[string]string
	tagIDs     map[string]string
	txIDs      map[string]string
	txStamp    map[string]string
	ledger     map[string]string
}

// Build returns the synthetic ledger.
func Build() (*Ledger, error) {
	b := &builder{
		accountIDs: map[string]string{}, accountCur: map[string]string{}, cats: map[string]catRef{},
		payeeIDs: map[string]string{}, tagIDs: map[string]string{}, txIDs: map[string]string{},
		txStamp: map[string]string{}, ledger: map[string]string{},
	}
	b.led = Ledger{BaseCurrency: "EUR"}
	b.addStatic()
	specs, err := b.specs()
	if err != nil {
		return nil, err
	}
	if err := b.post(specs); err != nil {
		return nil, err
	}
	b.addReviewReasons()
	fillEmpty(&b.led)
	return &b.led, nil
}

func (b *builder) addAccount(key, name, typ, cur string, opening int64, isDefault bool) {
	id := uuid("account", key)
	b.accountIDs[key], b.accountCur[key] = id, cur
	b.led.UserAccounts = append(b.led.UserAccounts, UserAccount{
		ID: id, Name: name, NormalizedName: strings.ToLower(name), Type: typ, Currency: cur,
		OpeningBalanceMinor: opening, OpenedOn: "2024-09-01", BalanceStartDate: "2024-09-01",
		IsDefault: Flag(isDefault), CreditBalanceStyle: "owed", CreatedAt: staticStamp, UpdatedAt: staticStamp,
	})
}

func (b *builder) addCategory(key, name, kind, desc, role, icon, tint string) {
	id := uuid("category", key)
	b.cats[key] = catRef{id: id, kind: kind}
	c := Category{
		ID: id, Name: name, NormalizedName: strings.ToLower(name), Kind: kind,
		CreatedAt: staticStamp, UpdatedAt: staticStamp,
	}
	if desc != "" {
		c.Description = ptr(desc)
	}
	if role != "" {
		c.SystemRole = ptr(role)
	}
	if icon != "" {
		c.IconName = ptr(icon)
	}
	if tint != "" {
		c.TintName = ptr(tint)
	}
	b.led.Categories = append(b.led.Categories, c)
}

func (b *builder) addPayee(key, name string) {
	id := uuid("payee", key)
	b.payeeIDs[key] = id
	b.led.Payees = append(b.led.Payees, Payee{
		ID: id, Name: name, NormalizedName: strings.ToLower(name), CreatedAt: staticStamp, UpdatedAt: staticStamp,
	})
}

func (b *builder) addStatic() {
	b.addAccount("current", "Current account", "checking", "EUR", 125000, true)
	b.addAccount("savings", "Savings", "savings", "EUR", 800000, false)
	b.addAccount("wallet-ron", "Travel wallet RON", "cash", "RON", 150000, false)

	b.addCategory("groceries", "Groceries", "expense", "Food and drink for home", "", "cart.fill", "green")
	b.addCategory("dining", "Dining out", "expense", "", "", "fork.knife", "orange")
	b.addCategory("transport", "Transport", "expense", "", "", "car.fill", "blue")
	b.addCategory("rent", "Rent and utilities", "expense", "", "", "house.fill", "indigo")
	b.addCategory("household", "Household", "expense", "Cleaning, tools and small goods", "", "shippingbox.fill", "teal")
	b.addCategory("uncat-expense", "Uncategorized Expense", "expense", "", "uncategorized_expense", "", "")
	b.addCategory("salary", "Salary", "income", "", "", "creditcard.fill", "mint")
	b.addCategory("uncat-income", "Uncategorized Income", "income", "", "uncategorized_income", "", "")

	for _, p := range [][2]string{
		{"employer", "Northwind Employer"}, {"landlord", "Casa Landlord"}, {"alfa", "Supermarket Alfa"},
		{"beta", "Supermarket Beta"}, {"luna", "Cafe Luna"}, {"bistro", "Bistro Central"},
		{"transit", "City Transit"}, {"hardware", "Hardware Store"}, {"hyper", "Hypermarket Delta"},
		{"megapiata", "Mega Piata"}, {"freelance", "Freelance Client"}, {"cafe-ron", "Cafenea Dacia"},
	} {
		b.addPayee(p[0], p[1])
	}
	for _, t := range [][2]string{{"holiday", "Holiday"}, {"work", "Work"}} {
		id := uuid("tag", t[0])
		b.tagIDs[t[0]] = id
		b.led.Tags = append(b.led.Tags, Tag{
			ID: id, Name: t[1], NormalizedName: strings.ToLower(t[1]), CreatedAt: staticStamp, UpdatedAt: staticStamp,
		})
	}
}

func monthDate(m, day int) string {
	t := time.Date(firstMonthYear, firstMonth+time.Month(m), day, 0, 0, 0, 0, time.UTC)
	return t.Format("2006-01-02")
}

func monthLabel(m int) string { return monthDate(m, 1)[:7] }

func (b *builder) specs() ([]txSpec, error) {
	rng := &splitmix64{state: 20260511}
	var out []txSpec
	for key, acct := range map[string]string{"current": "EUR", "savings": "EUR", "wallet-ron": "RON"} {
		var amount int64
		for _, a := range b.led.UserAccounts {
			if a.ID == b.accountIDs[key] {
				amount = a.OpeningBalanceMinor
			}
		}
		out = append(out, txSpec{
			key: "opening-" + key, typ: "opening_balance", date: "2024-09-01", amount: amount,
			currency: acct, account: key,
		})
	}
	for m := 0; m < monthCount; m++ {
		l := monthLabel(m)
		raise := int64(m/12) * 10000
		out = append(out,
			txSpec{key: "salary-" + l, typ: "income", date: monthDate(m, 25), amount: 260000 + raise,
				currency: "EUR", account: "current", category: "salary", payee: "employer"},
			txSpec{key: "rent-" + l, typ: "expense", date: monthDate(m, 3), amount: 85000 + int64(m/12)*2500,
				currency: "EUR", account: "current", category: "rent", payee: "landlord"},
			txSpec{key: "groceries1-" + l, typ: "expense", date: monthDate(m, 4+rng.intn(8)),
				amount: int64(2500 + rng.intn(9000)), currency: "EUR", account: "current",
				category: "groceries", payee: "alfa"},
			txSpec{key: "groceries2-" + l, typ: "expense", date: monthDate(m, 14+rng.intn(14)),
				amount: int64(2500 + rng.intn(9000)), currency: "EUR", account: "current",
				category: "groceries", payee: "beta"},
			txSpec{key: "dining-" + l, typ: "expense", date: monthDate(m, 5+rng.intn(23)),
				amount: int64(1800 + rng.intn(4500)), currency: "EUR", account: "current",
				category: "dining", payee: []string{"luna", "bistro"}[m%2]},
			txSpec{key: "transport-" + l, typ: "expense", date: monthDate(m, 2), amount: 5000,
				currency: "EUR", account: "current", category: "transport", payee: "transit"},
			txSpec{key: "ron-groceries-" + l, typ: "expense", date: monthDate(m, 6+rng.intn(20)),
				amount: int64(8000 + rng.intn(25000)), currency: "RON", account: "wallet-ron",
				category: "groceries", payee: "megapiata"},
		)
		if m%2 == 0 {
			out = append(out, txSpec{key: "ron-dining-" + l, typ: "expense", date: monthDate(m, 8+rng.intn(18)),
				amount: int64(3500 + rng.intn(9000)), currency: "RON", account: "wallet-ron",
				category: "dining", payee: "cafe-ron"})
		}
		if m%3 == 2 {
			out = append(out, txSpec{key: "ron-income-" + l, typ: "income", date: monthDate(m, 20),
				amount: int64(60000 + rng.intn(20000)), currency: "RON", account: "wallet-ron",
				category: "salary", payee: "freelance", note: "Invoice paid in cash"})
		}
	}
	for _, m := range []int{4, 11, 19} {
		out = append(out, txSpec{key: "uncat-expense-" + monthLabel(m), typ: "expense", date: monthDate(m, 15),
			amount: int64(1200 + rng.intn(3000)), currency: "EUR", account: "current", category: "uncat-expense"})
	}
	out = append(out,
		txSpec{key: "uncat-income", typ: "income", date: monthDate(14, 12), amount: 15000, currency: "EUR",
			account: "current", category: "uncat-income", note: "Birthday gift"},
		txSpec{key: "transfer-1", typ: "transfer", date: "2025-03-10", amount: 50000, currency: "EUR",
			account: "current", toAcct: "savings", toAmount: 50000, note: "Rainy day fund"},
		txSpec{key: "split-1", typ: "expense", date: "2026-01-18", amount: 8750, currency: "EUR",
			account: "current", payee: "hyper", note: "Weekend shop",
			legs: []legSpec{{"groceries", 6400, "Food"}, {"household", 2350, "Cleaning supplies"}}},
		txSpec{key: "hardware-1", typ: "expense", date: "2025-11-20", amount: 8999, currency: "EUR",
			account: "current", category: "household", payee: "hardware", tags: []string{"work"}},
		txSpec{key: "refund-1", typ: "refund", date: "2025-12-05", amount: 8999, currency: "EUR",
			account: "current", category: "household", payee: "hardware", linked: "hardware-1",
			note: "Returned unopened"},
		txSpec{key: "receipt-1", typ: "expense", date: "2026-09-12", amount: 1110, currency: "EUR",
			account: "current", payee: "alfa",
			legs: []legSpec{{"groceries", 770, ""}, {"household", 340, ""}}},
	)
	tagged := map[string][]string{
		"dining-2025-08": {"holiday"}, "transport-2025-08": {"holiday"}, "groceries1-2025-08": {"holiday"},
		"dining-2026-03": {"work"},
	}
	for i := range out {
		if t, ok := tagged[out[i].key]; ok {
			out[i].tags = t
			delete(tagged, out[i].key)
		}
	}
	if len(tagged) != 0 {
		return nil, fmt.Errorf("tagged specs not found: %v", tagged)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].date != out[j].date {
			return out[i].date < out[j].date
		}
		// Opening balances first on their date, then by key, so the order is total.
		oi, oj := out[i].typ == "opening_balance", out[j].typ == "opening_balance"
		if oi != oj {
			return oi
		}
		return out[i].key < out[j].key
	})
	return out, nil
}

// ledgerID is LedgerAccountResolver: one user_account per account, one category account per
// (category, currency) and one internal account per (kind, currency), created on first use.
func (b *builder) ledgerID(kind, ref, cur, stamp string) string {
	k := kind + "|" + ref + "|" + cur
	if kind == "user_account" {
		k = kind + "|" + ref
	}
	if id, ok := b.ledger[k]; ok {
		return id
	}
	id := uuid("ledger", k)
	b.ledger[k] = id
	la := LedgerAccount{ID: id, Kind: kind, Currency: cur, CreatedAt: stamp}
	switch kind {
	case "user_account":
		la.UserAccountID = ptr(b.accountIDs[ref])
	case "expense_category", "income_category":
		la.CategoryID = ptr(b.cats[ref].id)
	}
	b.led.LedgerAccounts = append(b.led.LedgerAccounts, la)
	return id
}

func (b *builder) categoryLedger(catKey, cur, stamp string) string {
	if b.cats[catKey].kind == "income" {
		return b.ledgerID("income_category", catKey, cur, stamp)
	}
	return b.ledgerID("expense_category", catKey, cur, stamp)
}

type posting struct {
	account string
	side    string
	amount  int64
}

func (b *builder) post(specs []txSpec) error {
	rng := &splitmix64{state: 77}
	for _, s := range specs {
		stamp := s.date + "T00:00:00Z"
		if s.typ != "opening_balance" {
			stamp = fmt.Sprintf("%sT%02d:%02d:00Z", s.date, 7+rng.intn(15), rng.intn(60))
		}
		id := uuid("tx", s.key)
		b.txIDs[s.key], b.txStamp[s.key] = id, stamp
		tx := Transaction{
			ID: id, Type: s.typ, TransactionDate: s.date, AmountMinor: s.amount, Currency: s.currency,
			AccountID: b.accountIDs[s.account], Source: "manual", CreatedAt: stamp, UpdatedAt: stamp,
		}
		if s.category != "" {
			tx.CategoryID = ptr(b.cats[s.category].id)
		}
		if s.payee != "" {
			tx.PayeeID = ptr(b.payeeIDs[s.payee])
		}
		if s.note != "" {
			tx.Note = ptr(s.note)
		}
		if s.linked != "" {
			linked, ok := b.txIDs[s.linked]
			if !ok {
				return fmt.Errorf("refund %s links to unknown %s", s.key, s.linked)
			}
			tx.LinkedTransactionID = ptr(linked)
		}
		user := b.ledgerID("user_account", s.account, s.currency, stamp)
		var ps []posting
		switch s.typ {
		case "opening_balance":
			// SetupOpeningBalanceWriter: debit the account, credit opening equity.
			eq := b.ledgerID("opening_equity", "", s.currency, stamp)
			ps = []posting{{user, "debit", s.amount}, {eq, "credit", s.amount}}
		case "expense", "income":
			legs := s.legs
			if len(legs) == 0 {
				legs = []legSpec{{category: s.category, amount: s.amount}}
			}
			side, userSide := "debit", "credit"
			if s.typ == "income" {
				side, userSide = "credit", "debit"
			}
			for _, l := range legs {
				ps = append(ps, posting{b.categoryLedger(l.category, s.currency, stamp), side, l.amount})
			}
			ps = append(ps, posting{user, userSide, s.amount})
			if len(s.legs) > 0 {
				for i, l := range s.legs {
					leg := TransactionSplitLeg{
						ID: uuid("leg", fmt.Sprintf("%s|%d", s.key, i)), TransactionID: id,
						CategoryID: b.cats[l.category].id, AmountMinor: l.amount, LineOrder: int64(i), CreatedAt: stamp,
					}
					if l.note != "" {
						leg.Note = ptr(l.note)
					}
					b.led.TransactionSplitLegs = append(b.led.TransactionSplitLegs, leg)
				}
			}
		case "transfer":
			tx.ToAccountID = ptr(b.accountIDs[s.toAcct])
			tx.ToAmountMinor = ptr(s.toAmount)
			tx.ToCurrency = ptr(b.accountCur[s.toAcct])
			to := b.ledgerID("user_account", s.toAcct, b.accountCur[s.toAcct], stamp)
			ps = []posting{{to, "debit", s.toAmount}, {user, "credit", s.amount}}
		case "refund":
			ps = []posting{{user, "debit", s.amount}, {b.categoryLedger(s.category, s.currency, stamp), "credit", s.amount}}
		default:
			return fmt.Errorf("unsupported type %s", s.typ)
		}
		for i, p := range ps {
			b.led.LedgerEntries = append(b.led.LedgerEntries, LedgerEntry{
				ID: uuid("entry", fmt.Sprintf("%s|%d", s.key, i)), TransactionID: id, LedgerAccountID: p.account,
				Side: p.side, AmountMinor: p.amount, LineOrder: int64(i), CreatedAt: stamp,
			})
		}
		b.led.Transactions = append(b.led.Transactions, tx)
		for _, t := range s.tags {
			b.led.TransactionTags = append(b.led.TransactionTags, TransactionTag{
				TransactionID: id, TagID: b.tagIDs[t], CreatedAt: stamp,
			})
		}
		if s.key == "receipt-1" {
			b.addReceipt(s, id, stamp)
		}
	}
	return nil
}

// addReceipt attaches the receipt: three lines, two categories, no paid-another-way part, so the
// lines total equals the transaction amount (ReceiptApplyService.insertReceipt).
func (b *builder) addReceipt(s txSpec, txID, stamp string) {
	rid := uuid("receipt", s.key)
	lines := []struct {
		desc, ptype, cat string
		gross, discount  int64
	}{
		{"BIO MILK 1L", "dairy_eggs", "groceries", 320, 0},
		{"Whole grain  bread", "bakery", "groceries", 500, 50},
		{"Dish soap", "household_supplies", "household", 340, 0},
	}
	var total int64
	for i, l := range lines {
		net := l.gross - l.discount
		total += net
		key := strings.Join(strings.Fields(strings.ToLower(l.desc)), " ") // TransactionRuleTextNormalizer, ASCII subset
		b.led.ReceiptLines = append(b.led.ReceiptLines, ReceiptLine{
			ID: uuid("receiptline", fmt.Sprintf("%s|%d", s.key, i)), ReceiptID: rid, LineOrder: int64(i),
			Description: l.desc, NormalizedKey: key, GrossMinor: l.gross, DiscountMinor: l.discount,
			NetMinor: net, ProductType: l.ptype, CategoryID: b.cats[l.cat].id,
		})
		b.led.ReceiptProductMemories = append(b.led.ReceiptProductMemories, ReceiptProductMemory{
			NormalizedKey: key, DisplayText: l.desc, ProductType: l.ptype, ConfirmedCount: 1, UpdatedAt: stamp,
		})
	}
	b.led.Receipts = append(b.led.Receipts, Receipt{
		ID: rid, TransactionID: txID, Currency: s.currency, ReceiptDate: ptr(s.date), LinesTotalMinor: total,
		PaidAnotherWayMinor: 0, PaidAnotherWayCoverage: "all_lines", AppliedAmountMinor: s.amount,
		ParserVersion: 1, CreatedAt: stamp, UpdatedAt: stamp,
	})
}

// addReviewReasons adds the review-reason rows of mirror schema 1.3 to the first five transactions
// in generation order. future_reason is a reason the app does not have, which proves that the
// mirror's DDL leaves the reason open.
func (b *builder) addReviewReasons() {
	rows := []struct{ reason, status string }{
		{"uncategorized", "active"}, {"missing_payee", "active"}, {"possible_duplicate", "active"},
		{"missing_payee", "dismissed"}, {"future_reason", "active"},
	}
	for i, r := range rows {
		tx := b.led.Transactions[i]
		b.led.TransactionReviewReasons = append(b.led.TransactionReviewReasons, TransactionReviewReason{
			TransactionID: tx.ID, Reason: r.reason, Status: r.status, CreatedAt: tx.CreatedAt, UpdatedAt: tx.UpdatedAt,
		})
	}
}

// fillEmpty turns every nil slice into an empty one so each table encodes as [] and never null.
func fillEmpty(s *Ledger) {
	v := reflect.ValueOf(s).Elem()
	for i := 0; i < v.NumField(); i++ {
		f := v.Field(i)
		if f.Kind() == reflect.Slice && f.IsNil() {
			f.Set(reflect.MakeSlice(f.Type(), 0, 0))
		}
	}
}
