package proposal

import (
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

const base = `{"kind":"transaction.create","transaction":{"account_id":"A1","amount_minor":1250,"category_id":"C1",` +
	`"currency":"EUR","note":null,"payee_id":null,"payee_name":"Corner Café","split_legs":[],"tag_ids":[],` +
	`"to_account_id":null,"to_amount_minor":null,"to_currency":null,"transaction_date":"2026-11-09","type":"expense"},"v":1}`

// with edits base and fails the test if old is not in it.
func with(t *testing.T, old, replacement string) string {
	t.Helper()
	if !strings.Contains(base, old) {
		t.Fatalf("base lacks %q", old)
	}

	return strings.Replace(base, old, replacement, 1)
}

func str(s string) *string { return &s }
func num(n int64) *int64   { return &n }

func valid(edit func(*Transaction)) Proposal {
	tx := Transaction{
		AccountID: "A1", AmountMinor: 1250, CategoryID: str("C1"), Currency: "EUR", PayeeName: str("Corner Café"),
		SplitLegs: []Leg{}, TagIDs: []string{}, TransactionDate: "2026-11-09", Type: TypeExpense,
	}
	edit(&tx)

	return Proposal{Kind: Kind, V: Version, Transaction: &tx}
}

func TestValidProposalsRoundTrip(t *testing.T) {
	tests := map[string]func(*Transaction){
		"simple expense": func(*Transaction) {},
		"split expense": func(tx *Transaction) {
			tx.CategoryID = nil
			tx.SplitLegs = []Leg{{AmountMinor: 1000, CategoryID: "C1"}, {AmountMinor: 250, CategoryID: "C2", Note: str("tip")}}
		},
		"income": func(tx *Transaction) { tx.Type = TypeIncome },
		"same-currency transfer": func(tx *Transaction) {
			tx.Type, tx.CategoryID, tx.PayeeName = TypeTransfer, nil, nil
			tx.ToAccountID, tx.ToAmountMinor, tx.ToCurrency = str("A2"), num(1250), str("EUR")
		},
		"cross-currency transfer": func(tx *Transaction) {
			tx.Type, tx.CategoryID, tx.PayeeName = TypeTransfer, nil, nil
			tx.ToAccountID, tx.ToAmountMinor, tx.ToCurrency = str("A2"), num(1400), str("USD")
		},
		"refund":      func(tx *Transaction) { tx.Type = TypeRefund },
		"payee by ID": func(tx *Transaction) { tx.PayeeName, tx.PayeeID = nil, str("P1") },
		"no payee":    func(tx *Transaction) { tx.PayeeName = nil },
		"tags and note": func(tx *Transaction) {
			tx.TagIDs, tx.Note = []string{"T1", "T 2"}, str("lunch 🍜 with a colleague")
		},
		"largest amount": func(tx *Transaction) { tx.AmountMinor = specenc.MaxIntegerMagnitude },
		"leap day":       func(tx *Transaction) { tx.TransactionDate = "2024-02-29" },
	}
	for name, edit := range tests {
		t.Run(name, func(t *testing.T) {
			want := valid(edit)
			got, err := Decode(Marshal(want))
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(*got, want) {
				t.Errorf("round trip changed the proposal:\n got %+v\nwant %+v", *got.Transaction, *want.Transaction)
			}
		})
	}
	if got := string(Marshal(valid(func(*Transaction) {}))); got != base {
		t.Errorf("Marshal:\n got %s\nwant %s", got, base)
	}
}

func legsJSON(n int) string {
	var legs []string
	for i := range n {
		legs = append(legs, `{"amount_minor":1,"category_id":"C`+strconv.Itoa(i)+`","note":null}`)
	}

	return "[" + strings.Join(legs, ",") + "]"
}

func TestRejections(t *testing.T) {
	noCategory := func(legs string) string {
		return strings.Replace(with(t, `"category_id":"C1"`, `"category_id":null`), `"split_legs":[]`, `"split_legs":`+legs, 1)
	}
	transfer := func(edit ...string) string {
		s := with(t, `"category_id":"C1"`, `"category_id":null`)
		s = strings.Replace(s, `"payee_name":"Corner Café"`, `"payee_name":null`, 1)
		s = strings.Replace(s, `"type":"expense"`, `"type":"transfer"`, 1)
		s = strings.Replace(s, `"to_account_id":null,"to_amount_minor":null,"to_currency":null`,
			`"to_account_id":"A2","to_amount_minor":1400,"to_currency":"USD"`, 1)
		for i := 0; i < len(edit); i += 2 {
			if !strings.Contains(s, edit[i]) {
				t.Fatalf("transfer lacks %q", edit[i])
			}
			s = strings.Replace(s, edit[i], edit[i+1], 1)
		}

		return s
	}
	tests := []struct {
		name, input, reason string
	}{
		{"empty", "", ReasonMalformed},
		{"truncated", base[:40], ReasonMalformed},
		{"trailing data", base + "{}", ReasonMalformed},
		{"trailing space is JSON whitespace", base + " ", ""},
		{"byte order mark", "\xef\xbb\xbf" + base, ReasonMalformed},
		{"invalid UTF-8", with(t, "Corner", "Corn\xffer"), ReasonMalformed},
		{"an array", "[]", ReasonMalformed},
		{"duplicate top member", with(t, `"v":1}`, `"v":1,"v":1}`), ReasonMalformed},
		{"duplicate transaction member", with(t, `"note":null`, `"note":null,"note":null`), ReasonMalformed},
		{"missing top member", with(t, `,"v":1`, ``), ReasonMalformed},
		{"extra top member", with(t, `"v":1}`, `"v":1,"x":1}`), ReasonMalformed},
		{"kind format", with(t, `"transaction.create"`, `"Transaction"`), ReasonMalformed},
		{"v is 0", with(t, `"v":1}`, `"v":0}`), ReasonMalformed},
		{"v is a string", with(t, `"v":1}`, `"v":"1"}`), ReasonMalformed},
		{"transaction is a string", `{"kind":"transaction.create","transaction":"x","v":1}`, ReasonMalformed},
		{"missing transaction member", with(t, `"note":null,`, ``), ReasonMalformed},
		{"extra transaction member", with(t, `"note":null`, `"note":null,"x":1`), ReasonMalformed},
		{"unknown type", with(t, `"type":"expense"`, `"type":"balance_adjustment"`), ReasonMalformed},
		{"amount with fraction", with(t, `1250`, `1250.0`), ReasonMalformed},
		{"amount with exponent", with(t, `1250`, `1e3`), ReasonMalformed},
		{"amount above 2^53 - 1", with(t, `1250`, `9007199254740992`), ReasonMalformed},
		{"amount below -(2^53 - 1)", with(t, `1250`, `-9007199254740992`), ReasonMalformed},
		{"amount is a string", with(t, `1250`, `"1250"`), ReasonMalformed},
		{"currency lower case", with(t, `"EUR"`, `"eur"`), ReasonMalformed},
		{"currency of four letters", with(t, `"EUR"`, `"EURO"`), ReasonMalformed},
		{"empty account", with(t, `"A1"`, `""`), ReasonMalformed},
		{"null account", with(t, `"A1"`, `null`), ReasonMalformed},
		{"account with a tab", with(t, `"A1"`, `"A\t1"`), ReasonMalformed},
		{"account of 129 bytes", with(t, `"A1"`, `"`+strings.Repeat("a", 129)+`"`), ReasonMalformed},
		{"account of 64 bytes is a key", with(t, `"A1"`, `"`+strings.Repeat("a", 64)+`"`), ""},
		{"both payees", with(t, `"payee_id":null`, `"payee_id":"P1"`), ReasonMalformed},
		{"21 tags", with(t, `"tag_ids":[]`, `"tag_ids":[`+strings.TrimSuffix(strings.Repeat(`"t",`, 21), ",")+`]`), ReasonMalformed},
		{"duplicate tag", with(t, `"tag_ids":[]`, `"tag_ids":["a","a"]`), ReasonMalformed},
		{"tag is a number", with(t, `"tag_ids":[]`, `"tag_ids":[1]`), ReasonMalformed},
		{"legs is an object", with(t, `"split_legs":[]`, `"split_legs":{}`), ReasonMalformed},
		{"leg lacks a member", noCategory(`[{"amount_minor":1,"category_id":"C"}]`), ReasonMalformed},
		{"leg note is a number", noCategory(`[{"amount_minor":1,"category_id":"C","note":1},{"amount_minor":1249,"category_id":"D","note":null}]`), ReasonMalformed},
		{"note is a number", with(t, `"note":null`, `"note":1`), ReasonMalformed},
		{"date is a number", with(t, `"2026-11-09"`, `20261109`), ReasonMalformed},

		{"unknown kind", with(t, `"transaction.create"`, `"transaction.edit"`), ReasonUnsupported},
		{"v is 2", with(t, `"v":1}`, `"v":2}`), ReasonUnsupported},
		{"unknown kind with an empty transaction", `{"kind":"transaction.edit","transaction":{},"v":1}`, ReasonUnsupported},

		{"amount 0", with(t, `1250`, `0`), ReasonAmountInvalid},
		{"negative amount", with(t, `1250`, `-5`), ReasonAmountInvalid},
		{"to_amount 0", transfer(`1400`, `0`), ReasonAmountInvalid},
		{"leg amount 0", noCategory(`[{"amount_minor":0,"category_id":"C","note":null},{"amount_minor":1250,"category_id":"D","note":null}]`), ReasonAmountInvalid},

		{"category and legs", with(t, `"split_legs":[]`, `"split_legs":`+legsJSON(2)), ReasonSplitInvalid},
		{"neither category nor legs", with(t, `"category_id":"C1"`, `"category_id":null`), ReasonSplitInvalid},
		{"refund without a category", strings.Replace(with(t, `"category_id":"C1"`, `"category_id":null`), "expense", "refund", 1), ReasonSplitInvalid},
		{"refund with legs", strings.Replace(with(t, `"split_legs":[]`, `"split_legs":`+legsJSON(2)), "expense", "refund", 1), ReasonSplitInvalid},
		{"one leg", noCategory(`[{"amount_minor":1250,"category_id":"C","note":null}]`), ReasonSplitInvalid},
		{"21 legs", strings.Replace(noCategory(legsJSON(21)), `"amount_minor":1250`, `"amount_minor":21`, 1), ReasonSplitInvalid},
		{"uneven split", noCategory(`[{"amount_minor":1000,"category_id":"C","note":null},{"amount_minor":249,"category_id":"D","note":null}]`), ReasonSplitInvalid},
		{"repeated leg category", noCategory(`[{"amount_minor":1000,"category_id":"C","note":null},{"amount_minor":250,"category_id":"C","note":null}]`), ReasonSplitInvalid},

		{"transfer without a destination", transfer(`"to_account_id":"A2"`, `"to_account_id":null`), ReasonTransferInvalid},
		{"transfer without a destination currency", transfer(`"to_currency":"USD"`, `"to_currency":null`), ReasonTransferInvalid},
		{"transfer to the same account", transfer(`"to_account_id":"A2"`, `"to_account_id":"A1"`), ReasonTransferInvalid},
		{"transfer with a category", transfer(`"category_id":null`, `"category_id":"C1"`), ReasonTransferInvalid},
		{"transfer with a payee name", transfer(`"payee_name":null`, `"payee_name":"X"`), ReasonTransferInvalid},
		{"transfer with a payee ID", transfer(`"payee_id":null`, `"payee_id":"P1"`), ReasonTransferInvalid},
		{"transfer with legs", transfer(`"split_legs":[]`, `"split_legs":`+legsJSON(2)), ReasonTransferInvalid},
		{"same currency, two amounts", transfer(`"to_currency":"USD"`, `"to_currency":"EUR"`), ReasonTransferInvalid},
		{"expense with a destination", with(t, `"to_account_id":null`, `"to_account_id":"A2"`), ReasonTransferInvalid},
		{"expense with a destination amount", with(t, `"to_amount_minor":null`, `"to_amount_minor":5`), ReasonTransferInvalid},

		{"payee not NFC", with(t, `Corner Café`, `Cafe\u0301`), ReasonTextInvalid},
		{"payee with a newline", with(t, `Corner Café`, `Corner\nCafé`), ReasonTextInvalid},
		{"payee with DEL", with(t, `Corner Café`, `Corner\u007fCafé`), ReasonTextInvalid},
		{"payee with a C1 control", with(t, `Corner Café`, `Corner\u0085Café`), ReasonTextInvalid},
		{"empty payee", with(t, `Corner Café`, ``), ReasonTextInvalid},
		{"blank payee", with(t, `Corner Café`, ` \u00a0\u3000`), ReasonTextInvalid},
		{"payee of 201 characters", with(t, `Corner Café`, strings.Repeat("a", 201)), ReasonTextInvalid},
		{"payee of 200 characters", with(t, `Corner Café`, strings.Repeat("é", 200)), ""},
		{"payee of 200 characters in 201 scalars (x with an acute accent has no composed form)", with(t, `Corner Café`, strings.Repeat("a", 199)+`x\u0301`), ReasonTextInvalid},
		{"note with a right-to-left override", with(t, `"note":null`, `"note":"a\u202eb"`), ReasonTextInvalid},
		{"note with an isolate", with(t, `"note":null`, `"note":"a\u2066b"`), ReasonTextInvalid},
		{"blank note", with(t, `"note":null`, `"note":"  "`), ReasonTextInvalid},
		{"note of 401 characters", with(t, `"note":null`, `"note":"`+strings.Repeat("n", 401)+`"`), ReasonTextInvalid},
		{"note of 400 characters", with(t, `"note":null`, `"note":"`+strings.Repeat("n", 400)+`"`), ""},
		{"leg note with a tab", noCategory(`[{"amount_minor":1000,"category_id":"C","note":"a\tb"},{"amount_minor":250,"category_id":"D","note":null}]`), ReasonTextInvalid},

		{"February 30", with(t, `2026-11-09`, `2026-02-30`), ReasonDateInvalid},
		{"month 13", with(t, `2026-11-09`, `2026-13-01`), ReasonDateInvalid},
		{"short month", with(t, `2026-11-09`, `2026-1-09`), ReasonDateInvalid},
		{"no hyphens", with(t, `2026-11-09`, `20261109`), ReasonDateInvalid},
		{"year 0000", with(t, `2026-11-09`, `0000-01-01`), ReasonDateInvalid},
		{"Feb 29 in a common year", with(t, `2026-11-09`, `2026-02-29`), ReasonDateInvalid},
		{"empty date", with(t, `2026-11-09`, ``), ReasonDateInvalid},

		// The first failure wins, in the order of section 2.4.
		{"amount before split", strings.Replace(with(t, `1250`, `0`), `"split_legs":[]`, `"split_legs":`+legsJSON(2), 1), ReasonAmountInvalid},
		{"split before transfer", with(t, `"category_id":"C1"`, `"category_id":null`), ReasonSplitInvalid},
		{"transfer before text", strings.Replace(with(t, `"to_account_id":null`, `"to_account_id":"A2"`), `Corner Café`, `\n`, 1), ReasonTransferInvalid},
		{"text before date", strings.Replace(with(t, `2026-11-09`, `2026-02-30`), `Corner Café`, `\n`, 1), ReasonTextInvalid},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			p, err := Decode([]byte(test.input))
			if test.reason == "" {
				if err != nil || p == nil {
					t.Fatalf("rejected a valid proposal: %v", err)
				}

				return
			}
			if got := Reason(err); got != test.reason {
				t.Fatalf("reason = %q (%v), want %q", got, err, test.reason)
			}
			if specenc.CodeOf(err) != Code(test.reason) {
				t.Errorf("code = %q", specenc.CodeOf(err))
			}
			if (p != nil && p.Transaction != nil) || (test.reason == ReasonUnsupported) != (p != nil) {
				t.Errorf("proposal on rejection: %+v", p)
			}
		})
	}
}

func TestUnsupportedKeepsKindAndVersion(t *testing.T) {
	p, err := Decode([]byte(`{"kind":"transaction.edit","transaction":{},"v":3}`))
	if Reason(err) != ReasonUnsupported || p == nil || p.Kind != "transaction.edit" || p.V != 3 || p.Transaction != nil {
		t.Fatalf("p = %+v, err = %v", p, err)
	}
}

func TestReason(t *testing.T) {
	if Reason(nil) != "" || Reason(specenc.Errorf("header.malformed", "x")) != "" {
		t.Error("Reason accepted a foreign error")
	}
	if Code(ReasonTextInvalid) != "proposal.text_invalid" {
		t.Error(Code(ReasonTextInvalid))
	}
}

// ParseJSON turns an unpaired surrogate escape into U+FFFD; Decode must refuse it (section 2.1).
func TestSurrogateEscapes(t *testing.T) {
	note := func(escapes string) string { return with(t, `"note":null`, `"note":"x`+escapes+`y"`) }
	tests := []struct {
		name, input string
		ok          bool
	}{
		{"unpaired high", note("BS" + "ud800"), false},
		{"unpaired low", note("BS" + "udc00"), false},
		{"reversed pair", note("BS" + "udc00BS" + "ud800"), false},
		{"high followed by a letter", note("BS" + "ud83dBS" + "u0041"), false},
		{"high at the end of the string", note("BS" + "udbff"), false},
		{"two highs", note("BS" + "ud83dBS" + "ud83d"), false},
		{"valid pair", note("BS" + "ud83dBS" + "ude00"), true},
		{"valid pair in upper case", note("BS" + "uD83DBS" + "uDE00"), true},
		{"escaped backslash before u", note("BS" + "BS" + "ud800"), true},
		{"escaped backslash then a pair", note("BS" + "BS" + "BS" + "ud83dBS" + "ude00"), true},
		{"unpaired in a leg note", with(t, `"split_legs":[]`, `"split_legs":[{"amount_minor":1,"category_id":"C","note":"BS`+"ud800"+`"}]`), false},
		{"unpaired in a payee name", with(t, `Corner Café`, `BS`+"udfff"), false},
		{"BMP escape", note("BS" + "u00e9"), true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			input := strings.ReplaceAll(test.input, "BS", "\\")
			_, err := Decode([]byte(input))
			switch {
			case test.ok && Reason(err) == ReasonMalformed:
				t.Fatalf("rejected: %v", err)
			case !test.ok && Reason(err) != ReasonMalformed:
				t.Fatalf("reason = %q (%v), want malformed", Reason(err), err)
			}
		})
	}
	// A valid pair is accepted as one character, and the text is kept.
	p, err := Decode([]byte(strings.ReplaceAll(note("BS"+"ud83dBS"+"ude00"), "BS", "\\")))
	if err != nil || *p.Transaction.Note != "x\U0001F600y" {
		t.Fatalf("valid pair: %v", err)
	}
}

// Go's encoder escapes U+2028 and U+2029; JSON does not require it and JSON.stringify does not, so
// the builder writes them raw, and the browser's builder (web/src/spec/proposal.test.ts) pins the
// same literal text.
func TestMarshalWritesLineSeparatorsRaw(t *testing.T) {
	ls, ps := "\u2028", "\u2029"
	want := `{"kind":"transaction.create","transaction":{"account_id":"A1","amount_minor":1250,"category_id":"C1",` +
		`"currency":"EUR","note":"a` + ls + `b` + ps + `c","payee_id":null,"payee_name":"Corner Café","split_legs":[],"tag_ids":[],` +
		`"to_account_id":null,"to_amount_minor":null,"to_currency":null,"transaction_date":"2026-11-09","type":"expense"},"v":1}`
	got := string(Marshal(valid(func(tx *Transaction) { tx.Note = str("a" + ls + "b" + ps + "c") })))
	if got != want {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
	decoded, err := Decode([]byte(got))
	if err != nil || *decoded.Transaction.Note != "a"+ls+"b"+ps+"c" {
		t.Fatalf("Decode = %v", err)
	}
	// A backslash followed by the letters u2028 is not a separator: it is still escaped.
	escaped := string(Marshal(valid(func(tx *Transaction) { tx.Note = str(`x\u2028y"z`) })))
	if !strings.Contains(escaped, `"note":"x\\u2028y\"z"`) {
		t.Errorf("escapes changed: %s", escaped)
	}
}
