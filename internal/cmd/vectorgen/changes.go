package main

import (
	"fmt"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

// changesTx is the transaction the change proposals name.
var changesTx = mid("changes", "transaction")

// importTx is a transaction ID as the phone's CSV import stores it: a 64-hex document digest and a
// row number, longer than 64 bytes.
var importTx = "csv-import-pending:" + strings.Repeat("737ad369", 8) + ":12"

type changeExpect struct {
	OK        bool   `json:"ok"`
	Kind      string `json:"kind,omitempty"` // for ok: which kind the plaintext decodes to
	Canonical *bool  `json:"canonical,omitempty"`
	Reason    string `json:"reason,omitempty"`
	Code      string `json:"code,omitempty"`
}

type changeCase struct {
	Name        string       `json:"name"`
	Description string       `json:"description"`
	Input       string       `json:"input"`
	Expect      changeExpect `json:"expect"`
}

// moneyBase and the helpers below describe an expense in Groceries, as the mirror shows it.
func moneyBase() *proposal.MoneyGroup {
	return &proposal.MoneyGroup{Type: proposal.TypeExpense, AmountMinor: 1250, CategoryID: sp(catGroceries), SplitLegs: []proposal.Leg{}}
}

func money(edit func(*proposal.MoneyGroup)) *proposal.MoneyGroup {
	m := moneyBase()
	edit(m)

	return m
}

func transferMoney(account string, toAmount int64, toCurrency string) *proposal.MoneyGroup {
	return &proposal.MoneyGroup{
		Type: proposal.TypeTransfer, AmountMinor: 1250, SplitLegs: []proposal.Leg{}, ToAccountID: sp(account),
		ToAmountMinor: ip(toAmount), ToCurrency: sp(toCurrency),
	}
}

func upd(base, changes proposal.Fields) proposal.Update {
	return proposal.Update{TransactionID: changesTx, BaseSemanticRevision: 3, Base: base, Changes: changes}
}

func note(s *string) *proposal.NoteGroup { return &proposal.NoteGroup{Note: s} }
func tags(ids ...string) *proposal.TagsGroup {
	if ids == nil {
		ids = []string{}
	}

	return &proposal.TagsGroup{TagIDs: ids}
}

// updateText writes an update with the members given as JSON text, for the rejections.
func updateText(base, changes string) string {
	return `{"base":` + base + `,"base_semantic_revision":3,"changes":` + changes +
		`,"kind":"transaction.update","transaction_id":"` + changesTx + `","v":1}`
}

func deleteText(extra string) string {
	return `{"base_semantic_revision":3` + extra + `,"kind":"transaction.delete","transaction_id":"` + changesTx + `","v":1}`
}

func reviewText(dismiss string) string {
	return `{"dismiss":` + dismiss + `,"kind":"transaction.review","transaction_id":"` + changesTx + `","v":1}`
}

const (
	moneyBaseText = `{"amount_minor":1250,"category_id":"` + catGroceries + `","payee_id":null,"payee_name":null,"split_legs":[],` +
		`"to_account_id":null,"to_amount_minor":null,"to_currency":null,"type":"expense"}`
	moneyNewText = `{"amount_minor":1250,"category_id":"` + catDining + `","payee_id":null,"payee_name":null,"split_legs":[],` +
		`"to_account_id":null,"to_amount_minor":null,"to_currency":null,"type":"expense"}`
)

func buildChangeProposals() (any, error) {
	var cases []changeCase
	valid := func(name, desc, kind string, input []byte) {
		canonical := true
		cases = append(cases, changeCase{name, desc, string(input), changeExpect{OK: true, Kind: kind, Canonical: &canonical}})
	}
	validUpdate := func(name, desc string, u proposal.Update) {
		valid(name, desc, proposal.KindUpdate, proposal.MarshalUpdate(u))
	}
	reject := func(name, desc, input, reason string) {
		cases = append(cases, changeCase{name, desc, input, changeExpect{Reason: reason, Code: proposal.Code(reason)}})
	}
	both := func(name, desc string, base, changes proposal.Fields) { validUpdate(name, desc, upd(base, changes)) }

	// Valid proposals.
	both("valid-update-note-only", "A note added to a transaction that had none.",
		proposal.Fields{Note: note(nil)}, proposal.Fields{Note: note(sp("Lunch with Ana"))})
	both("valid-update-note-cleared", "A note cleared: changes.note is null.",
		proposal.Fields{Note: note(sp("Lunch"))}, proposal.Fields{Note: note(nil)})
	both("valid-update-tags-only", "A tag added.",
		proposal.Fields{Tags: tags(tagWork)}, proposal.Fields{Tags: tags(tagWork, tagHoliday)})
	both("valid-update-tags-removed", "Every tag removed.",
		proposal.Fields{Tags: tags(tagWork)}, proposal.Fields{Tags: tags()})
	both("valid-update-tags-reordered-and-changed", "Tags change and are listed in a different order than base: tags are a set, and the sets differ.",
		proposal.Fields{Tags: tags(tagWork, tagHoliday)}, proposal.Fields{Tags: tags(tagHoliday)})
	both("valid-update-date", "A date change.",
		proposal.Fields{Date: sp("2026-11-01")}, proposal.Fields{Date: sp("2026-11-02")})
	both("valid-update-account", "The account group: the account and its currency change together.",
		proposal.Fields{Account: &proposal.AccountGroup{AccountID: accCurrent, Currency: "EUR"}},
		proposal.Fields{Account: &proposal.AccountGroup{AccountID: accTravel, Currency: "RON"}})
	both("valid-update-recategorize", "A recategorization: the whole money group is sent.",
		proposal.Fields{Money: moneyBase()}, proposal.Fields{Money: money(func(m *proposal.MoneyGroup) { m.CategoryID = sp(catDining) })})
	both("valid-update-new-payee-by-name", "A new payee by name: payee_name is set, payee_id is null, and base.payee_name is null.",
		proposal.Fields{Money: moneyBase()}, proposal.Fields{Money: money(func(m *proposal.MoneyGroup) { m.PayeeName = sp("Corner Café") })})
	both("valid-update-existing-payee", "An existing payee chosen.",
		proposal.Fields{Money: moneyBase()}, proposal.Fields{Money: money(func(m *proposal.MoneyGroup) { m.PayeeID = sp(payeeAlfa) })})
	split := []proposal.Leg{{AmountMinor: 900, CategoryID: catGroceries}, {AmountMinor: 350, CategoryID: catDining, Note: sp("coffee")}}
	both("valid-update-split-to-unsplit", "A split expense becomes one category.",
		proposal.Fields{Money: money(func(m *proposal.MoneyGroup) { m.CategoryID, m.SplitLegs = nil, split })},
		proposal.Fields{Money: moneyBase()})
	both("valid-update-unsplit-to-split", "An expense with one category becomes a split.",
		proposal.Fields{Money: moneyBase()},
		proposal.Fields{Money: money(func(m *proposal.MoneyGroup) { m.CategoryID, m.SplitLegs = nil, split })})
	both("valid-update-expense-to-income", "A type change among expense, income and refund: the whole money group is sent.",
		proposal.Fields{Money: moneyBase()}, proposal.Fields{Money: money(func(m *proposal.MoneyGroup) { m.Type, m.CategoryID = proposal.TypeIncome, sp(catSalary) })})
	both("valid-update-cross-currency-transfer-amounts", "The amounts of a cross-currency transfer change: money group alone, so the account-group rules are left to the phone.",
		proposal.Fields{Money: transferMoney(accSavings, 6200, "RON")}, proposal.Fields{Money: func() *proposal.MoneyGroup {
			m := transferMoney(accSavings, 6300, "RON")
			m.AmountMinor = 1300

			return m
		}()})
	both("valid-update-same-currency-transfer-amounts-without-account-group", "A same-currency transfer given two different amounts, with no account group in changes: the phone checks it on the merged transaction (transfer_invalid there), not the reader.",
		proposal.Fields{Money: transferMoney(accSavings, 1250, "EUR")}, proposal.Fields{Money: transferMoney(accSavings, 1300, "EUR")})
	both("valid-update-two-groups", "Two groups at once.",
		proposal.Fields{Date: sp("2026-11-01"), Note: note(nil)}, proposal.Fields{Date: sp("2026-11-02"), Note: note(sp("moved"))})
	both("valid-update-all-groups", "All five groups at once.",
		proposal.Fields{Date: sp("2026-11-01"), Account: &proposal.AccountGroup{AccountID: accCurrent, Currency: "EUR"}, Money: moneyBase(), Note: note(nil), Tags: tags()},
		proposal.Fields{Date: sp("2026-11-02"), Account: &proposal.AccountGroup{AccountID: accSavings, Currency: "EUR"},
			Money: money(func(m *proposal.MoneyGroup) { m.AmountMinor, m.CategoryID = 1300, sp(catDining) }), Note: note(sp("all")), Tags: tags(tagWork)})
	both("valid-update-non-nfc-base", "A base note in NFD (e and a combining acute accent): base has no text rule. changes.note is NFC.",
		proposal.Fields{Note: note(sp("Café"))}, proposal.Fields{Note: note(sp("Café"))})
	both("valid-update-base-note-with-control-character", "A base note with a tab: base has no text rule.",
		proposal.Fields{Note: note(sp("a\tb"))}, proposal.Fields{Note: note(nil)})
	both("valid-update-base-amount-zero", "base.amount_minor 0: base has no value rule, only the shape.",
		proposal.Fields{Money: money(func(m *proposal.MoneyGroup) { m.AmountMinor = 0 })}, proposal.Fields{Money: moneyBase()})
	u := upd(proposal.Fields{Note: note(nil)}, proposal.Fields{Note: note(sp("x"))})
	u.BaseSemanticRevision = 0
	validUpdate("valid-update-base-semantic-revision-zero", "base_semantic_revision 0.", u)
	longTx := upd(proposal.Fields{Money: moneyBase()}, proposal.Fields{Money: money(func(m *proposal.MoneyGroup) { m.CategoryID = sp(catDining) })})
	longTx.TransactionID = importTx
	validUpdate("valid-update-import-transaction-id", "A transaction_id of "+fmt.Sprint(len(importTx))+" bytes, as the phone's CSV import stores it (erratum 2026-12-02: row keys are 1 to 128 bytes).", longTx)
	valid("valid-delete", "A deletion.", proposal.KindDelete, proposal.MarshalDelete(proposal.Delete{TransactionID: changesTx, BaseSemanticRevision: 3}))
	valid("valid-review-one-reason", "One reason dismissed.", proposal.KindReview,
		proposal.MarshalReview(proposal.Review{TransactionID: changesTx, Dismiss: []string{"possible_duplicate"}}))
	valid("valid-review-three-reasons", "All three dismissible reasons.", proposal.KindReview,
		proposal.MarshalReview(proposal.Review{TransactionID: changesTx, Dismiss: []string{"low_confidence_date", "missing_payee", "possible_duplicate"}}))

	// malformed.
	good := updateText(`{"note":null}`, `{"note":"x"}`)
	reject("malformed-update-unknown-top-member", "An unknown top-level member.", strings.TrimSuffix(good, "}")+`,"x":1}`, "malformed")
	reject("malformed-update-missing-base", "base is missing.", `{"base_semantic_revision":3,"changes":{"note":"x"},"kind":"transaction.update","transaction_id":"`+changesTx+`","v":1}`, "malformed")
	reject("malformed-update-missing-revision", "base_semantic_revision is missing.", `{"base":{"note":null},"changes":{"note":"x"},"kind":"transaction.update","transaction_id":"`+changesTx+`","v":1}`, "malformed")
	reject("malformed-update-negative-revision", "base_semantic_revision -1.", strings.Replace(good, `"base_semantic_revision":3`, `"base_semantic_revision":-1`, 1), "malformed")
	reject("malformed-update-revision-string", "base_semantic_revision is a string.", strings.Replace(good, `"base_semantic_revision":3`, `"base_semantic_revision":"3"`, 1), "malformed")
	reject("malformed-update-revision-above-safe-range", "base_semantic_revision 2^53.", strings.Replace(good, `"base_semantic_revision":3`, `"base_semantic_revision":9007199254740992`, 1), "malformed")
	reject("malformed-update-transaction-id-129-bytes", "transaction_id of 129 bytes.", strings.Replace(good, `"`+changesTx+`"`, `"`+strings.Repeat("t", 129)+`"`, 1), "malformed")
	reject("malformed-update-transaction-id-empty", "transaction_id is empty.", strings.Replace(good, `"`+changesTx+`"`, `""`, 1), "malformed")
	reject("malformed-update-duplicate-member", "base_semantic_revision twice.", strings.Replace(good, `"base_semantic_revision":3`, `"base_semantic_revision":3,"base_semantic_revision":3`, 1), "malformed")
	reject("malformed-update-changes-not-an-object", "changes is an array.", updateText(`{"note":null}`, `[]`), "malformed")
	reject("malformed-update-unknown-changes-member", "A changes member outside the fourteen.", updateText(`{"note":null}`, `{"colour":"red","note":"x"}`), "malformed")
	reject("malformed-update-unknown-base-member", "A base member outside the fourteen.", updateText(`{"colour":"red","note":null}`, `{"note":"x"}`), "malformed")
	reject("malformed-update-duplicate-tag", "The same tag twice in changes.", updateText(`{"tag_ids":[]}`, `{"tag_ids":["a","a"]}`), "malformed")
	reject("malformed-update-21-tags-in-base", "21 tags in base.", updateText(`{"tag_ids":[`+strings.TrimSuffix(strings.Repeat(`"t",`, 21), ",")+`]}`, `{"tag_ids":[]}`), "malformed")
	reject("malformed-update-both-payee-members", "payee_id and payee_name both set in changes.",
		updateText(moneyBaseText, strings.Replace(moneyNewText, `"payee_id":null,"payee_name":null`, `"payee_id":"`+payeeAlfa+`","payee_name":"X"`, 1)), "malformed")
	reject("malformed-update-currency-lower-case-in-base", "base.currency eur.", updateText(`{"account_id":"`+accCurrent+`","currency":"eur"}`, `{"account_id":"`+accSavings+`","currency":"EUR"}`), "malformed")
	reject("malformed-update-type-unknown", "changes.type is balance_adjustment.", updateText(moneyBaseText, strings.Replace(moneyNewText, `"type":"expense"`, `"type":"balance_adjustment"`, 1)), "malformed")
	reject("malformed-update-21-legs-in-base", "21 legs in base.", updateText(`{"split_legs":`+legsJSON(21)+`}`, `{"split_legs":[]}`), "malformed")
	reject("malformed-update-surrogate-in-note", "An unpaired surrogate escape in changes.note.", updateText(`{"note":null}`, `{"note":"x`+backslash+`ud800y"}`), "malformed")
	reject("malformed-delete-extra-member", "A deletion with an extra member.", deleteText(`,"x":1`), "malformed")
	reject("malformed-delete-missing-revision", "A deletion without base_semantic_revision.", `{"kind":"transaction.delete","transaction_id":"`+changesTx+`","v":1}`, "malformed")
	reject("malformed-delete-negative-revision", "A deletion with revision -1.", strings.Replace(deleteText(``), `:3`, `:-1`, 1), "malformed")
	reject("malformed-review-empty-dismiss", "dismiss is empty.", reviewText(`[]`), "malformed")
	reject("malformed-review-repeated-value", "The same reason twice.", reviewText(`["missing_payee","missing_payee"]`), "malformed")
	reject("malformed-review-uncategorized", "uncategorized cannot be dismissed from the website.", reviewText(`["uncategorized"]`), "malformed")
	reject("malformed-review-collision-reason", "possible_reconciled_transfer_collision stays on the phone.", reviewText(`["possible_reconciled_transfer_collision"]`), "malformed")
	reject("malformed-review-four-values", "Four values.", reviewText(`["low_confidence_date","missing_payee","possible_duplicate","x"]`), "malformed")
	reject("malformed-review-not-an-array", "dismiss is a string.", reviewText(`"missing_payee"`), "malformed")
	reject("malformed-review-extra-member", "A review answer with an extra member.", strings.TrimSuffix(reviewText(`["missing_payee"]`), "}")+`,"x":1}`, "malformed")
	reject("malformed-kind-format-update", "kind with an upper-case letter.", strings.Replace(good, `"transaction.update"`, `"Transaction.Update"`, 1), "malformed")

	// unsupported (inbox.md 6.1).
	reject("unsupported-update-v2", "transaction.update at v 2 with an update-shaped body: a Phase 3 kind at another version is unsupported as soon as kind and v are read.",
		strings.Replace(good, `"v":1`, `"v":2`, 1), "unsupported")
	reject("unsupported-delete-v2", "transaction.delete at v 2.", strings.Replace(deleteText(``), `"v":1`, `"v":2`, 1), "unsupported")
	reject("unsupported-review-v2", "transaction.review at v 2.", strings.Replace(reviewText(`["missing_payee"]`), `"v":1`, `"v":2`, 1), "unsupported")
	reject("unsupported-update-v2-with-a-broken-body", "transaction.update at v 2: the body is not looked at.", `{"kind":"transaction.update","v":2}`, "unsupported")
	create := string(proposal.Marshal(expense(nil)))
	reject("unsupported-unknown-kind-with-the-phase-2-shape", "An unknown kind whose top level is kind, transaction and v: unsupported.",
		strings.Replace(create, `"transaction.create"`, `"transaction.edit"`, 1), "unsupported")
	reject("malformed-unknown-kind-with-an-extra-top-member", "An unknown kind with an extra top-level member: Phase 2's top-level shape check comes first, so malformed.",
		strings.TrimSuffix(strings.Replace(create, `"transaction.create"`, `"transaction.edit"`, 1), "}")+`,"x":1}`, "malformed")
	reject("malformed-unknown-kind-with-an-update-shaped-body", "An unknown kind with an update-shaped body: not a Phase 3 kind, so Phase 2's top-level shape check applies and fails.",
		strings.Replace(good, `"transaction.update"`, `"transaction.edit"`, 1), "malformed")
	reject("unsupported-create-v2", "transaction.create at v 2 with the Phase 2 shape.", strings.Replace(create, `"v":1`, `"v":2`, 1), "unsupported")

	// change_invalid.
	reject("change-empty-changes", "changes and base are both empty.", updateText(`{}`, `{}`), "change_invalid")
	reject("change-category-without-split-legs", "category_id alone: a partial money group.", updateText(`{"category_id":"`+catGroceries+`"}`, `{"category_id":"`+catDining+`"}`), "change_invalid")
	reject("change-account-id-without-currency", "account_id alone: a partial account group.", updateText(`{"account_id":"`+accCurrent+`"}`, `{"account_id":"`+accSavings+`"}`), "change_invalid")
	reject("change-currency-without-account-id", "currency alone.", updateText(`{"currency":"EUR"}`, `{"currency":"RON"}`), "change_invalid")
	reject("change-partial-money-group", "type alone.", updateText(`{"type":"expense"}`, `{"type":"income"}`), "change_invalid")
	reject("change-base-members-differ", "base has tag_ids where changes has note.", updateText(`{"tag_ids":[]}`, `{"note":"x"}`), "change_invalid")
	reject("change-base-lacks-a-member", "changes has note and tag_ids, base only note.", updateText(`{"note":null}`, `{"note":"x","tag_ids":[]}`), "change_invalid")
	reject("change-base-has-a-spare-member", "base has note and tag_ids, changes only note.", updateText(`{"note":null,"tag_ids":[]}`, `{"note":"x"}`), "change_invalid")
	reject("change-base-payee-name-not-null", "base.payee_name is not null: a stored transaction has no new-payee name.",
		updateText(strings.Replace(moneyBaseText, `"payee_name":null`, `"payee_name":"X"`, 1), moneyNewText), "change_invalid")
	reject("change-no-op-note", "changes equal base.", updateText(`{"note":"x"}`, `{"note":"x"}`), "change_invalid")
	reject("change-no-op-money", "The whole money group equal to base.", updateText(moneyBaseText, moneyBaseText), "change_invalid")
	reject("change-no-op-tags-reordered", "Tags are a set: the same tags in another order are a no-op.", updateText(`{"tag_ids":["`+tagWork+`","`+tagHoliday+`"]}`, `{"tag_ids":["`+tagHoliday+`","`+tagWork+`"]}`), "change_invalid")
	reject("change-no-op-two-groups", "Two groups, both equal to base.", updateText(`{"note":"x","transaction_date":"2026-11-01"}`, `{"note":"x","transaction_date":"2026-11-01"}`), "change_invalid")
	toTransfer := `{"amount_minor":1250,"category_id":null,"payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"` + accSavings + `","to_amount_minor":1250,"to_currency":"EUR","type":"transfer"}`
	reject("change-to-transfer", "An expense becomes a transfer.", updateText(moneyBaseText, toTransfer), "change_invalid")
	reject("change-from-transfer", "A transfer becomes an expense.", updateText(toTransfer, moneyNewText), "change_invalid")
	reject("change-refund-to-transfer", "A refund becomes a transfer.", updateText(strings.Replace(moneyBaseText, `"expense"`, `"refund"`, 1), toTransfer), "change_invalid")

	// Reasons 4 to 8 on changes.
	reject("amount-zero-in-changes", "changes.amount_minor 0.", updateText(moneyBaseText, strings.Replace(moneyNewText, `"amount_minor":1250`, `"amount_minor":0`, 1)), "amount_invalid")
	noCat := strings.Replace(moneyNewText, `"category_id":"`+catDining+`"`, `"category_id":null`, 1)
	reject("amount-leg-zero-in-changes", "A leg of 0 in changes.", updateText(moneyBaseText, strings.Replace(noCat, `"split_legs":[]`, `"split_legs":[{"amount_minor":0,"category_id":"C","note":null},{"amount_minor":1250,"category_id":"D","note":null}]`, 1)), "amount_invalid")
	reject("split-does-not-sum", "Legs of 1000 and 249 for 1250.", updateText(moneyBaseText, strings.Replace(strings.Replace(moneyNewText, `"category_id":"`+catDining+`"`, `"category_id":null`, 1), `"split_legs":[]`, `"split_legs":[{"amount_minor":1000,"category_id":"C","note":null},{"amount_minor":249,"category_id":"D","note":null}]`, 1)), "split_invalid")
	reject("split-category-and-legs-in-changes", "Both a category and legs.", updateText(moneyBaseText, strings.Replace(moneyNewText, `"split_legs":[]`, `"split_legs":`+legsJSON(2), 1)), "split_invalid")
	reject("split-neither-in-changes", "Neither a category nor legs on an expense.", updateText(moneyBaseText, strings.Replace(moneyNewText, `"category_id":"`+catDining+`"`, `"category_id":null`, 1)), "split_invalid")
	transferBase := toTransfer
	reject("transfer-with-payee-in-changes", "A transfer with a payee name.", updateText(transferBase, strings.Replace(transferBase, `"payee_name":null`, `"payee_name":"X"`, 1)), "transfer_invalid")
	reject("transfer-to-the-same-account-in-changes", "A transfer whose to_account_id equals account_id, with both groups in changes.",
		updateText(`{"account_id":"`+accCurrent+`","amount_minor":1250,"category_id":null,"currency":"EUR","payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"`+accSavings+`","to_amount_minor":1250,"to_currency":"EUR","type":"transfer"}`,
			`{"account_id":"`+accSavings+`","amount_minor":1250,"category_id":null,"currency":"EUR","payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"`+accSavings+`","to_amount_minor":1250,"to_currency":"EUR","type":"transfer"}`), "transfer_invalid")
	reject("transfer-same-currency-two-amounts-with-the-account-group", "to_currency equals currency but the amounts differ, with the account group in changes.",
		updateText(`{"account_id":"`+accCurrent+`","amount_minor":1250,"category_id":null,"currency":"EUR","payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"`+accSavings+`","to_amount_minor":1250,"to_currency":"EUR","type":"transfer"}`,
			`{"account_id":"`+accCurrent+`","amount_minor":1250,"category_id":null,"currency":"EUR","payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"`+accSavings+`","to_amount_minor":1300,"to_currency":"EUR","type":"transfer"}`), "transfer_invalid")
	reject("text-note-not-nfc-in-changes", "changes.note in NFD.", updateText(`{"note":null}`, `{"note":"Cafe`+backslash+`u0301"}`), "text_invalid")
	reject("text-payee-name-blank-in-changes", "changes.payee_name of spaces.", updateText(moneyBaseText, strings.Replace(moneyNewText, `"payee_name":null`, `"payee_name":"  "`, 1)), "text_invalid")
	reject("text-leg-note-newline-in-changes", "A newline in a leg note.", updateText(moneyBaseText, strings.Replace(strings.Replace(moneyNewText, `"category_id":"`+catDining+`"`, `"category_id":null`, 1), `"split_legs":[]`, `"split_legs":[{"amount_minor":1000,"category_id":"C","note":"a`+backslash+`nb"},{"amount_minor":250,"category_id":"D","note":null}]`, 1)), "text_invalid")
	reject("date-2026-02-30", "A date that does not exist.", updateText(`{"transaction_date":"2026-11-01"}`, `{"transaction_date":"2026-02-30"}`), "date_invalid")
	reject("date-not-a-date-format", "A date in another format.", updateText(`{"transaction_date":"2026-11-01"}`, `{"transaction_date":"1 Nov 2026"}`), "date_invalid")

	// Order of reasons (inbox.md 6.5): the earlier reason wins.
	reject("order-malformed-before-change-invalid", "An empty changes object and an unknown base member: malformed wins.", updateText(`{"colour":"red"}`, `{}`), "malformed")
	reject("order-unsupported-before-malformed-body", "transaction.update v 2 with a body that would be malformed: unsupported wins.", `{"changes":1,"kind":"transaction.update","v":2}`, "unsupported")
	reject("order-change-invalid-before-amount", "A partial money group with an amount of 0 would be amount_invalid: a no-op base is checked first.",
		updateText(strings.Replace(moneyBaseText, `"amount_minor":1250`, `"amount_minor":0`, 1), strings.Replace(moneyBaseText, `"amount_minor":1250`, `"amount_minor":0`, 1)), "change_invalid")
	reject("order-change-invalid-before-text", "A no-op on a non-NFC note: change_invalid wins over text_invalid.", updateText(`{"note":"Cafe`+backslash+`u0301"}`, `{"note":"Cafe`+backslash+`u0301"}`), "change_invalid")
	reject("order-amount-before-split", "amount_minor 0 and a split that cannot sum: amount_invalid wins.",
		updateText(moneyBaseText, strings.Replace(strings.Replace(strings.Replace(moneyNewText, `"amount_minor":1250`, `"amount_minor":0`, 1), `"category_id":"`+catDining+`"`, `"category_id":null`, 1), `"split_legs":[]`, `"split_legs":`+legsJSON(2), 1)), "amount_invalid")
	reject("order-split-before-transfer", "A refund without a category and with a to_account_id: split_invalid wins over transfer_invalid.",
		updateText(strings.Replace(moneyBaseText, `"expense"`, `"refund"`, 1), strings.Replace(strings.Replace(strings.Replace(moneyNewText, `"expense"`, `"refund"`, 1), `"category_id":"`+catDining+`"`, `"category_id":null`, 1), `"to_account_id":null`, `"to_account_id":"`+accSavings+`"`, 1)), "split_invalid")
	reject("order-transfer-before-text", "A transfer member on an expense and a blank payee name: transfer_invalid wins.",
		updateText(moneyBaseText, strings.Replace(strings.Replace(moneyNewText, `"payee_name":null`, `"payee_name":" "`, 1), `"to_account_id":null`, `"to_account_id":"`+accSavings+`"`, 1)), "transfer_invalid")
	reject("order-text-before-date", "A non-NFC note and an impossible date, in two groups: text_invalid wins.",
		updateText(`{"note":null,"transaction_date":"2026-11-01"}`, `{"note":"Cafe`+backslash+`u0301","transaction_date":"2026-02-30"}`), "text_invalid")

	return map[string]any{
		"description": "Proposal cases for the Phase 3 kinds (inbox.md part 6): transaction.update, transaction.delete and transaction.review. Same format as proposal-v1.json. input is the exact plaintext. ok cases must decode to the kind named in expect.kind; with canonical true, a builder fed the decoded fields writes exactly input (members in ASCII order, no whitespace). A rejection names its reason and code (proposal. plus the reason). Valid cases hold the same JSON values as the browser would build. The order- cases carry two faults and the earlier reason of inbox.md 6.5 wins. unsupported- and malformed-unknown-kind- cases pin 6.1: a Phase 3 kind at another version is unsupported at once; any other unsupported pair keeps the top-level shape check of Phase 2.",
		"cases":       cases,
	}, nil
}
