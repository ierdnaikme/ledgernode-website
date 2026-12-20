package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

type proposalExpect struct {
	OK        bool   `json:"ok"`
	Canonical *bool  `json:"canonical,omitempty"` // for ok: input equals the canonical bytes a builder writes
	Note      string `json:"note,omitempty"`      // for ok: the decoded text of the note, when the case is about text
	Reason    string `json:"reason,omitempty"`
	Code      string `json:"code,omitempty"`
}

type proposalCase struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Input       string         `json:"input"`
	Expect      proposalExpect `json:"expect"`
}

func sp(s string) *string { return &s }
func ip(n int64) *int64   { return &n }

// backslash lets this file write JSON escapes without Go reading them.
const backslash = "\\"

// expense is the base of the rejection cases: a simple expense with a new payee.
func expense(edit func(*proposal.Transaction)) proposal.Proposal {
	tx := proposal.Transaction{
		AccountID: accCurrent, AmountMinor: 1250, CategoryID: sp(catGroceries), Currency: "EUR", PayeeName: sp("Corner Café"),
		SplitLegs: []proposal.Leg{}, TagIDs: []string{}, TransactionDate: "2026-11-09", Type: proposal.TypeExpense,
	}
	if edit != nil {
		edit(&tx)
	}

	return proposal.Proposal{Kind: proposal.Kind, V: proposal.Version, Transaction: &tx}
}

func transferTx(tx *proposal.Transaction, toCurrency string, toAmount int64) {
	tx.Type, tx.CategoryID, tx.PayeeName = proposal.TypeTransfer, nil, nil
	tx.ToAccountID, tx.ToAmountMinor, tx.ToCurrency = sp(accSavings), ip(toAmount), sp(toCurrency)
}

func legsJSON(n int) string {
	var legs []string
	for i := range n {
		legs = append(legs, `{"amount_minor":1,"category_id":"C`+strconv.Itoa(i)+`","note":null}`)
	}

	return "[" + strings.Join(legs, ",") + "]"
}

func buildProposals() (any, error) {
	var cases []proposalCase
	baseText := string(proposal.Marshal(expense(nil)))
	valid := func(name, desc string, p proposal.Proposal) {
		canonical := true
		cases = append(cases, proposalCase{name, desc, string(proposal.Marshal(p)), proposalExpect{OK: true, Canonical: &canonical}})
	}
	validText := func(name, desc, input, note string) {
		canonical := string(proposal.Marshal(expense(func(tx *proposal.Transaction) { tx.Note = sp(note) }))) == input
		cases = append(cases, proposalCase{name, desc, input, proposalExpect{OK: true, Canonical: &canonical, Note: note}})
	}
	reject := func(name, desc, input, reason string) {
		cases = append(cases, proposalCase{name, desc, input, proposalExpect{Reason: reason, Code: proposal.Code(reason)}})
	}
	with := func(old, repl string) string { return replace(old, repl)(baseText) }
	noteWith := func(text string) string { return with(`"note":null`, `"note":"`+text+`"`) }
	noCategory := func(legs string) string {
		return strings.Replace(with(`"category_id":"`+catGroceries+`"`, `"category_id":null`), `"split_legs":[]`, `"split_legs":`+legs, 1)
	}
	transfer := func(edits ...string) string {
		p := expense(func(tx *proposal.Transaction) { transferTx(tx, "RON", 6200) })
		s := string(proposal.Marshal(p))
		for i := 0; i+1 < len(edits); i += 2 {
			s = replace(edits[i], edits[i+1])(s)
		}

		return s
	}
	legs := func(a, b int, catA, catB string) string {
		return fmt.Sprintf(`[{"amount_minor":%d,"category_id":"%s","note":null},{"amount_minor":%d,"category_id":"%s","note":null}]`, a, catA, b, catB)
	}

	// Valid proposals.
	valid("valid-simple-expense", "An expense with an existing category and a new payee name.", expense(nil))
	valid("valid-split-expense", "An expense split over two categories, one leg with a note.", expense(func(tx *proposal.Transaction) {
		tx.CategoryID = nil
		tx.SplitLegs = []proposal.Leg{{AmountMinor: 900, CategoryID: catGroceries}, {AmountMinor: 350, CategoryID: catDining, Note: sp("coffee")}}
	}))
	valid("valid-income", "An income with a category and no payee.", expense(func(tx *proposal.Transaction) {
		tx.Type, tx.CategoryID, tx.PayeeName, tx.AmountMinor = proposal.TypeIncome, sp(catSalary), nil, 350000
	}))
	valid("valid-same-currency-transfer", "A transfer between two EUR accounts: both amounts equal.", expense(func(tx *proposal.Transaction) { transferTx(tx, "EUR", 1250) }))
	valid("valid-cross-currency-transfer", "A transfer from EUR to RON: two amounts, as the owner typed them.", expense(func(tx *proposal.Transaction) { transferTx(tx, "RON", 6200) }))
	valid("valid-refund", "A refund: an expense category, no link to the original, an existing payee.", expense(func(tx *proposal.Transaction) {
		tx.Type, tx.PayeeName, tx.PayeeID = proposal.TypeRefund, nil, sp(payeeAlfa)
	}))
	valid("valid-existing-payee", "An expense with an existing payee ID.", expense(func(tx *proposal.Transaction) { tx.PayeeName, tx.PayeeID = nil, sp(payeeAlfa) }))
	valid("valid-row-key-128-bytes", "A payee_id of 128 bytes, the longest row key (erratum 2026-12-02).", expense(func(tx *proposal.Transaction) { tx.PayeeName, tx.PayeeID = nil, sp(strings.Repeat("p", 128)) }))
	valid("valid-no-payee", "An expense with neither payee member: the save path adds missing_payee.", expense(func(tx *proposal.Transaction) { tx.PayeeName = nil }))
	valid("valid-tags-and-note", "Two tags and a note with non-ASCII text.", expense(func(tx *proposal.Transaction) {
		tx.TagIDs, tx.Note = []string{tagHoliday, tagWork}, sp("déjeuner – crème brûlée 🍮")
	}))
	valid("valid-largest-amount", "amount_minor 9007199254740991 (2^53 - 1).", expense(func(tx *proposal.Transaction) { tx.AmountMinor = 9007199254740991 }))
	valid("valid-leap-day", "2024-02-29.", expense(func(tx *proposal.Transaction) { tx.TransactionDate = "2024-02-29" }))
	valid("valid-payee-name-200-characters", "A payee name of exactly 200 Unicode scalar values.", expense(func(tx *proposal.Transaction) { tx.PayeeName = sp(strings.Repeat("é", 200)) }))
	valid("valid-note-400-characters", "A note of exactly 400 Unicode scalar values.", expense(func(tx *proposal.Transaction) { tx.Note = sp(strings.Repeat("n", 400)) }))
	valid("valid-twenty-legs", "A split of 20 legs, one minor unit each.", expense(func(tx *proposal.Transaction) {
		tx.CategoryID, tx.AmountMinor = nil, 20
		for i := range 20 {
			tx.SplitLegs = append(tx.SplitLegs, proposal.Leg{AmountMinor: 1, CategoryID: "category-" + strconv.Itoa(i)})
		}
	}))
	valid("valid-twenty-tags", "20 unique tag IDs.", expense(func(tx *proposal.Transaction) {
		for i := range 20 {
			tx.TagIDs = append(tx.TagIDs, "tag-"+strconv.Itoa(i))
		}
	}))
	validText("valid-surrogate-pair-escape", "A note written with the escaped surrogate pair for U+1F600: one character, not canonical text.",
		noteWith("x"+backslash+"ud83d"+backslash+"ude00y"), "x😀y")
	validText("valid-emoji-raw", "The same character written as UTF-8.", noteWith("x😀y"), "x😀y")
	validText("valid-escaped-backslash-before-u", "A note whose JSON is x, an escaped backslash, then ud800y: the text is a backslash and the letters ud800, not a surrogate.",
		noteWith("x"+backslash+backslash+"ud800y"), "x"+backslash+"ud800y")
	validText("valid-trailing-whitespace", "JSON whitespace after the object is not data.", baseText+" \n", "")

	// malformed.
	reject("malformed-empty", "No bytes.", "", "malformed")
	reject("malformed-truncated", "The text stops inside the object.", baseText[:40], "malformed")
	reject("malformed-trailing-data", "A second value after the object.", baseText+"{}", "malformed")
	reject("malformed-byte-order-mark", "A byte order mark before the object.", string(rune(0xfeff))+baseText, "malformed")
	reject("malformed-not-an-object", "An array.", "[]", "malformed")
	reject("malformed-duplicate-top-member", "v appears twice.", with(`"v":1}`, `"v":1,"v":1}`), "malformed")
	reject("malformed-duplicate-transaction-member", "note appears twice.", with(`"note":null`, `"note":null,"note":null`), "malformed")
	reject("malformed-missing-top-member", "v is missing.", with(`,"v":1`, ``), "malformed")
	reject("malformed-extra-top-member", "An unknown top-level member.", with(`"v":1}`, `"v":1,"x":1}`), "malformed")
	reject("malformed-kind-format", "kind has an upper-case letter.", with(`"transaction.create"`, `"Transaction"`), "malformed")
	reject("malformed-v-zero", "v is 0.", with(`"v":1}`, `"v":0}`), "malformed")
	reject("malformed-v-string", "v is a string.", with(`"v":1}`, `"v":"1"}`), "malformed")
	reject("malformed-transaction-not-an-object", "transaction is a string.", `{"kind":"transaction.create","transaction":"x","v":1}`, "malformed")
	reject("malformed-missing-transaction-member", "note is missing.", with(`"note":null,`, ``), "malformed")
	reject("malformed-extra-transaction-member", "An unknown member in transaction.", with(`"note":null`, `"note":null,"x":1`), "malformed")
	reject("malformed-unknown-type", "type is balance_adjustment.", with(`"type":"expense"`, `"type":"balance_adjustment"`), "malformed")
	reject("malformed-amount-fraction", "amount_minor 1250.0.", with(`1250`, `1250.0`), "malformed")
	reject("malformed-amount-exponent", "amount_minor 1e3.", with(`1250`, `1e3`), "malformed")
	reject("malformed-amount-above-safe-range", "amount_minor 9007199254740992 (2^53): an integer outside the safe range is malformed, not amount_invalid.", with(`1250`, `9007199254740992`), "malformed")
	reject("malformed-amount-below-safe-range", "amount_minor -9007199254740992.", with(`1250`, `-9007199254740992`), "malformed")
	reject("malformed-amount-string", "amount_minor is a string.", with(`1250`, `"1250"`), "malformed")
	reject("malformed-currency-lower-case", "currency eur.", with(`"EUR"`, `"eur"`), "malformed")
	reject("malformed-currency-four-letters", "currency EURO.", with(`"EUR"`, `"EURO"`), "malformed")
	reject("malformed-empty-account-id", "account_id is empty.", with(`"`+accCurrent+`"`, `""`), "malformed")
	reject("malformed-null-account-id", "account_id is null.", with(`"`+accCurrent+`"`, `null`), "malformed")
	reject("malformed-row-key-with-control", "account_id holds a tab.", with(`"`+accCurrent+`"`, `"A`+backslash+`t1"`), "malformed")
	reject("malformed-row-key-129-bytes", "account_id of 129 bytes.", with(`"`+accCurrent+`"`, `"`+strings.Repeat("a", 129)+`"`), "malformed")
	reject("malformed-both-payees", "payee_id and payee_name are both set.", with(`"payee_id":null`, `"payee_id":"`+payeeAlfa+`"`), "malformed")
	reject("malformed-21-tags", "21 tag IDs.", with(`"tag_ids":[]`, `"tag_ids":[`+strings.TrimSuffix(strings.Repeat(`"t",`, 21), ",")+`]`), "malformed")
	reject("malformed-duplicate-tag", "The same tag twice.", with(`"tag_ids":[]`, `"tag_ids":["a","a"]`), "malformed")
	reject("malformed-tag-not-a-string", "A tag ID that is a number.", with(`"tag_ids":[]`, `"tag_ids":[1]`), "malformed")
	reject("malformed-legs-not-an-array", "split_legs is an object.", with(`"split_legs":[]`, `"split_legs":{}`), "malformed")
	reject("malformed-leg-missing-member", "A leg without note.", noCategory(`[{"amount_minor":1,"category_id":"C"}]`), "malformed")
	reject("malformed-leg-note-number", "A leg note that is a number.", noCategory(`[{"amount_minor":1,"category_id":"C","note":1},{"amount_minor":1249,"category_id":"D","note":null}]`), "malformed")
	reject("malformed-note-number", "note is a number.", with(`"note":null`, `"note":1`), "malformed")
	reject("malformed-date-number", "transaction_date is a number.", with(`"2026-11-09"`, `20261109`), "malformed")
	reject("malformed-surrogate-unpaired-high", "A note with an escaped high surrogate and no low one. A parser that turns it into U+FFFD would accept it; the spec says it is malformed.",
		noteWith("x"+backslash+"ud800y"), "malformed")
	reject("malformed-surrogate-unpaired-low", "A note with an escaped low surrogate and no high one.", noteWith("x"+backslash+"udc00y"), "malformed")
	reject("malformed-surrogate-reversed-pair", "A low surrogate escape followed by a high one.", noteWith("x"+backslash+"udc00"+backslash+"ud800y"), "malformed")
	reject("malformed-surrogate-high-then-letter", "A high surrogate escape followed by an ordinary escape.", noteWith("x"+backslash+"ud83d"+backslash+"u0041"), "malformed")
	reject("malformed-surrogate-in-payee-name", "An unpaired low surrogate in payee_name.", with("Corner Café", backslash+"udfff"), "malformed")
	reject("malformed-surrogate-in-leg-note", "An unpaired high surrogate in a leg note.",
		noCategory(`[{"amount_minor":1000,"category_id":"C","note":"`+backslash+`ud800"},{"amount_minor":250,"category_id":"D","note":null}]`), "malformed")

	// unsupported.
	reject("unsupported-kind", "A well-formed kind that Phase 2 does not take.", with(`"transaction.create"`, `"transaction.edit"`), "unsupported")
	reject("unsupported-version", "v 2.", with(`"v":1}`, `"v":2}`), "unsupported")
	reject("unsupported-kind-with-an-empty-transaction", "An unsupported kind is reported before transaction is looked at beyond being an object.", `{"kind":"transaction.edit","transaction":{},"v":1}`, "unsupported")

	// amount_invalid.
	reject("amount-zero", "amount_minor 0.", with(`1250`, `0`), "amount_invalid")
	reject("amount-negative", "amount_minor -5.", with(`1250`, `-5`), "amount_invalid")
	reject("amount-to-amount-zero", "A transfer with to_amount_minor 0.", transfer(`6200`, `0`), "amount_invalid")
	reject("amount-leg-zero", "A leg with amount_minor 0.", noCategory(legs(0, 1250, "C", "D")), "amount_invalid")

	// split_invalid.
	reject("split-category-and-legs", "Both category_id and split_legs.", with(`"split_legs":[]`, `"split_legs":`+legsJSON(2)), "split_invalid")
	reject("split-neither-category-nor-legs", "An expense with neither.", with(`"category_id":"`+catGroceries+`"`, `"category_id":null`), "split_invalid")
	reject("split-refund-without-category", "A refund without a category.", strings.Replace(with(`"category_id":"`+catGroceries+`"`, `"category_id":null`), "expense", "refund", 1), "split_invalid")
	reject("split-refund-with-legs", "A refund with legs.", strings.Replace(with(`"split_legs":[]`, `"split_legs":`+legsJSON(2)), "expense", "refund", 1), "split_invalid")
	reject("split-one-leg", "A single leg.", noCategory(`[{"amount_minor":1250,"category_id":"C","note":null}]`), "split_invalid")
	reject("split-21-legs", "21 legs of one minor unit, summing to 21.", strings.Replace(noCategory(legsJSON(21)), `"amount_minor":1250`, `"amount_minor":21`, 1), "split_invalid")
	reject("split-uneven", "Legs of 1000 and 249 for an amount of 1250.", noCategory(legs(1000, 249, "C", "D")), "split_invalid")
	reject("split-repeated-category", "Two legs in the same category.", noCategory(legs(1000, 250, "C", "C")), "split_invalid")

	// transfer_invalid.
	reject("transfer-without-destination-account", "to_account_id is null.", transfer(`"to_account_id":"`+accSavings+`"`, `"to_account_id":null`), "transfer_invalid")
	reject("transfer-without-destination-currency", "to_currency is null.", transfer(`"to_currency":"RON"`, `"to_currency":null`), "transfer_invalid")
	reject("transfer-without-destination-amount", "to_amount_minor is null.", transfer(`"to_amount_minor":6200`, `"to_amount_minor":null`), "transfer_invalid")
	reject("transfer-to-the-same-account", "to_account_id equals account_id.", transfer(`"to_account_id":"`+accSavings+`"`, `"to_account_id":"`+accCurrent+`"`), "transfer_invalid")
	reject("transfer-with-category", "A transfer with a category.", transfer(`"category_id":null`, `"category_id":"`+catGroceries+`"`), "transfer_invalid")
	reject("transfer-with-payee-name", "A transfer with a payee name.", transfer(`"payee_name":null`, `"payee_name":"X"`), "transfer_invalid")
	reject("transfer-with-payee-id", "A transfer with a payee ID.", transfer(`"payee_id":null`, `"payee_id":"`+payeeAlfa+`"`), "transfer_invalid")
	reject("transfer-with-legs", "A transfer with split legs.", transfer(`"split_legs":[]`, `"split_legs":`+legsJSON(2)), "transfer_invalid")
	reject("transfer-same-currency-two-amounts", "to_currency equals currency but the amounts differ.", transfer(`"to_currency":"RON"`, `"to_currency":"EUR"`), "transfer_invalid")
	reject("transfer-members-on-an-expense", "to_account_id on an expense.", with(`"to_account_id":null`, `"to_account_id":"`+accSavings+`"`), "transfer_invalid")
	reject("transfer-amount-on-an-expense", "to_amount_minor on an expense.", with(`"to_amount_minor":null`, `"to_amount_minor":5`), "transfer_invalid")

	// text_invalid.
	reject("text-payee-not-nfc", "A payee name in NFD: e and a combining acute accent.", with("Corner Café", "Cafe"+backslash+"u0301"), "text_invalid")
	reject("text-payee-newline", "A newline in the payee name.", with("Corner Café", "Corner"+backslash+"nCafé"), "text_invalid")
	reject("text-payee-del", "DEL in the payee name.", with("Corner Café", "Corner"+backslash+"u007fCafé"), "text_invalid")
	reject("text-payee-c1-control", "U+0085 in the payee name.", with("Corner Café", "Corner"+backslash+"u0085Café"), "text_invalid")
	reject("text-payee-empty", "An empty payee name.", with("Corner Café", ""), "text_invalid")
	reject("text-payee-blank", "A payee name of spaces, a no-break space and an ideographic space.", with("Corner Café", " "+backslash+"u00a0"+backslash+"u3000"), "text_invalid")
	reject("text-payee-201-characters", "A payee name of 201 characters.", with("Corner Café", strings.Repeat("a", 201)), "text_invalid")
	reject("text-payee-201-scalars-in-200-characters", "200 characters in 201 scalars: x with a combining acute accent has no composed form. Scalars are counted.", with("Corner Café", strings.Repeat("a", 199)+"x"+backslash+"u0301"), "text_invalid")
	reject("text-note-right-to-left-override", "U+202E in a note.", noteWith("a"+backslash+"u202eb"), "text_invalid")
	reject("text-note-isolate", "U+2066 in a note.", noteWith("a"+backslash+"u2066b"), "text_invalid")
	reject("text-note-blank", "A note of two spaces.", noteWith("  "), "text_invalid")
	reject("text-note-401-characters", "A note of 401 characters.", noteWith(strings.Repeat("n", 401)), "text_invalid")
	reject("text-leg-note-tab", "A tab in a leg note.", noCategory(`[{"amount_minor":1000,"category_id":"C","note":"a`+backslash+`tb"},{"amount_minor":250,"category_id":"D","note":null}]`), "text_invalid")

	// date_invalid.
	reject("date-february-30", "2026-02-30.", with("2026-11-09", "2026-02-30"), "date_invalid")
	reject("date-february-29-in-a-common-year", "2026-02-29.", with("2026-11-09", "2026-02-29"), "date_invalid")
	reject("date-month-13", "2026-13-01.", with("2026-11-09", "2026-13-01"), "date_invalid")
	reject("date-short-month", "2026-1-09.", with("2026-11-09", "2026-1-09"), "date_invalid")
	reject("date-no-hyphens", "20261109.", with("2026-11-09", "20261109"), "date_invalid")
	reject("date-year-zero", "0000-01-01.", with("2026-11-09", "0000-01-01"), "date_invalid")
	reject("date-empty", "An empty date.", with("2026-11-09", ""), "date_invalid")

	// Order: with two faults, the earlier reason of spec/inbox.md section 2.4 wins.
	reject("order-malformed-before-unsupported", "An unsupported kind and an extra top-level member: malformed wins.", strings.Replace(with(`"transaction.create"`, `"transaction.edit"`), `"v":1}`, `"v":1,"x":1}`, 1), "malformed")
	reject("order-malformed-before-amount", "amount_minor 0 and an unknown type: malformed wins.", strings.Replace(with(`1250`, `0`), `"type":"expense"`, `"type":"other"`, 1), "malformed")
	reject("order-unsupported-before-amount", "An unsupported kind over a transaction with amount_minor 0: unsupported wins.", strings.Replace(with(`1250`, `0`), `"transaction.create"`, `"transaction.edit"`, 1), "unsupported")
	reject("order-amount-before-split", "amount_minor 0 and neither category nor legs: amount_invalid wins.", strings.Replace(with(`1250`, `0`), `"category_id":"`+catGroceries+`"`, `"category_id":null`, 1), "amount_invalid")
	reject("order-split-before-transfer", "No category and legs, and a to_account_id on an expense: split_invalid wins.", strings.Replace(with(`"to_account_id":null`, `"to_account_id":"`+accSavings+`"`), `"category_id":"`+catGroceries+`"`, `"category_id":null`, 1), "split_invalid")
	reject("order-transfer-before-text", "A transfer to the same account and a newline in the note: transfer_invalid wins.", strings.Replace(transfer(`"to_account_id":"`+accSavings+`"`, `"to_account_id":"`+accCurrent+`"`), `"note":null`, `"note":"`+backslash+`n"`, 1), "transfer_invalid")
	reject("order-text-before-date", "A newline in the note and 2026-02-30: text_invalid wins.", strings.Replace(with("2026-11-09", "2026-02-30"), `"note":null`, `"note":"`+backslash+`n"`, 1), "text_invalid")
	reject("order-surrogate-before-amount", "An unpaired surrogate and amount_minor 0: malformed wins.", strings.Replace(with(`1250`, `0`), `"note":null`, `"note":"`+backslash+`ud800"`, 1), "malformed")

	if err := checkProposalCases(cases); err != nil {
		return nil, err
	}

	return map[string]any{
		"description": "Proposal content cases (spec/inbox.md, part 2). input is the exact text of the plaintext of an item. An ok case must decode; with canonical true the text is also exactly what a builder writes (members in ASCII order, no whitespace), so a builder fed the decoded fields must produce these bytes. A rejection names the structural reason and its code (proposal. plus the reason). The first failure of section 2.4 wins, and the order- cases carry two faults. Row keys are those of mirror-1.1.json.",
		"cases":       cases,
	}, nil
}

// checkProposalCases runs every case through the Go reference.
func checkProposalCases(cases []proposalCase) error {
	for _, c := range cases {
		p, err := proposal.Decode([]byte(c.Input))
		if c.Expect.OK {
			if err != nil {
				return fmt.Errorf("%s: expected ok, got %w", c.Name, err)
			}
			if *c.Expect.Canonical != (string(proposal.Marshal(*p)) == c.Input) {
				return fmt.Errorf("%s: canonical flag is %v", c.Name, *c.Expect.Canonical)
			}
			if c.Expect.Note != "" && (p.Transaction.Note == nil || *p.Transaction.Note != c.Expect.Note) {
				return fmt.Errorf("%s: note differs", c.Name)
			}

			continue
		}
		if got := proposal.Reason(err); got != c.Expect.Reason {
			return fmt.Errorf("%s: reason %q, expected %q: %w", c.Name, got, c.Expect.Reason, err)
		}
	}

	return nil
}
