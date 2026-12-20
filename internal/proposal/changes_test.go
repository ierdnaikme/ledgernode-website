package proposal

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

func update(base, changes string) string {
	return `{"base":` + base + `,"base_semantic_revision":3,"changes":` + changes +
		`,"kind":"transaction.update","transaction_id":"T1","v":1}`
}

const (
	moneyBase = `{"amount_minor":1250,"category_id":"C1","payee_id":null,"payee_name":null,"split_legs":[],` +
		`"to_account_id":null,"to_amount_minor":null,"to_currency":null,"type":"expense"}`
	moneyNew = `{"amount_minor":1250,"category_id":"C2","payee_id":null,"payee_name":"Corner Café","split_legs":[],` +
		`"to_account_id":null,"to_amount_minor":null,"to_currency":null,"type":"expense"}`
)

// withMoney replaces members of moneyNew.
func withMoney(t *testing.T, edits map[string]any) string {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(moneyNew), &m); err != nil {
		t.Fatal(err)
	}
	for k, v := range edits {
		m[k] = v
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}

	return string(b)
}

func TestChangeValidProposalsRoundTrip(t *testing.T) {
	cases := map[string]string{
		"note":                   update(`{"note":null}`, `{"note":"Lunch with Ana"}`),
		"non-NFC base":           update(`{"note":"Café"}`, `{"note":"Cafe"}`),
		"tags":                   update(`{"tag_ids":["T1"]}`, `{"tag_ids":["T1","T2"]}`),
		"date":                   update(`{"transaction_date":"2026-11-01"}`, `{"transaction_date":"2026-11-02"}`),
		"account":                update(`{"account_id":"A1","currency":"EUR"}`, `{"account_id":"A2","currency":"USD"}`),
		"category and new payee": update(moneyBase, moneyNew),
		"two groups": update(`{"note":null,"transaction_date":"2026-11-01"}`,
			`{"note":"x","transaction_date":"2026-11-02"}`),
	}
	for name, input := range cases {
		t.Run(name, func(t *testing.T) {
			d, err := DecodeProposal([]byte(input))
			if err != nil {
				t.Fatal(err)
			}
			if d.Update == nil || d.Update.TransactionID != "T1" || d.Update.BaseSemanticRevision != 3 {
				t.Fatalf("decoded %+v", d)
			}
			if got := string(MarshalUpdate(*d.Update)); got != input && name != "non-NFC base" {
				t.Errorf("Marshal:\n got %s\nwant %s", got, input)
			}
			again, err := DecodeProposal(MarshalUpdate(*d.Update))
			if err != nil || !reflect.DeepEqual(again, d) {
				t.Errorf("round trip: %v", err)
			}
		})
	}
}

func TestChangeDeleteAndReview(t *testing.T) {
	d, err := DecodeProposal([]byte(`{"base_semantic_revision":0,"kind":"transaction.delete","transaction_id":"T1","v":1}`))
	if err != nil || d.Delete == nil || d.Delete.TransactionID != "T1" || d.Delete.BaseSemanticRevision != 0 {
		t.Fatalf("delete: %+v %v", d, err)
	}
	if got := string(MarshalDelete(*d.Delete)); got != `{"base_semantic_revision":0,"kind":"transaction.delete","transaction_id":"T1","v":1}` {
		t.Errorf("MarshalDelete: %s", got)
	}
	for _, list := range []string{`["possible_duplicate"]`, `["low_confidence_date","missing_payee","possible_duplicate"]`} {
		in := `{"dismiss":` + list + `,"kind":"transaction.review","transaction_id":"T1","v":1}`
		d, err := DecodeProposal([]byte(in))
		if err != nil || d.Review == nil {
			t.Fatalf("review %s: %v", list, err)
		}
		if got := string(MarshalReview(*d.Review)); got != in {
			t.Errorf("MarshalReview: %s", got)
		}
	}
}

// TestChangeRejections reaches every structural reason of every kind (part 6.5).
func TestChangeRejections(t *testing.T) {
	del := func(extra string) string {
		return `{"base_semantic_revision":3` + extra + `,"kind":"transaction.delete","transaction_id":"T1","v":1}`
	}
	rev := func(dismiss string) string {
		return `{"dismiss":` + dismiss + `,"kind":"transaction.review","transaction_id":"T1","v":1}`
	}
	tests := []struct{ name, input, reason string }{
		// malformed
		{"update: unknown top-level member", update(`{"note":null}`, `{"note":"x"}`)[:len(update(`{"note":null}`, `{"note":"x"}`))-1] + `,"x":1}`, ReasonMalformed},
		{"update: missing revision", `{"base":{"note":null},"changes":{"note":"x"},"kind":"transaction.update","transaction_id":"T1","v":1}`, ReasonMalformed},
		{"update: negative revision", `{"base":{"note":null},"base_semantic_revision":-1,"changes":{"note":"x"},"kind":"transaction.update","transaction_id":"T1","v":1}`, ReasonMalformed},
		{"update: member outside the fourteen", update(`{"note":null}`, `{"note":"x","colour":1}`), ReasonMalformed},
		{"update: member outside the fourteen in base", update(`{"note":null,"colour":1}`, `{"note":"x"}`), ReasonMalformed},
		{"update: bad tag", update(`{"tag_ids":[]}`, `{"tag_ids":["a","a"]}`), ReasonMalformed},
		{"update: both payee members", update(moneyBase, withMoney(t, map[string]any{"payee_id": "P1"})), ReasonMalformed},
		{"update: changes not an object", update(`{"note":null}`, `[]`), ReasonMalformed},
		{"update: bad currency in base", update(`{"account_id":"A1","currency":"eur"}`, `{"account_id":"A2","currency":"EUR"}`), ReasonMalformed},
		{"update: too many legs in base", update(`{"split_legs":[`+legs(21)+`]}`, `{"split_legs":[]}`), ReasonMalformed},
		{"delete: extra member", del(`,"x":1`), ReasonMalformed},
		{"delete: revision a string", `{"base_semantic_revision":"3","kind":"transaction.delete","transaction_id":"T1","v":1}`, ReasonMalformed},
		{"review: empty dismiss", rev(`[]`), ReasonMalformed},
		{"review: repeated value", rev(`["missing_payee","missing_payee"]`), ReasonMalformed},
		{"review: uncategorized", rev(`["uncategorized"]`), ReasonMalformed},
		{"review: four values", rev(`["low_confidence_date","missing_payee","possible_duplicate","x"]`), ReasonMalformed},
		{"not an object", `[]`, ReasonMalformed},
		// unsupported
		{"update v2", `{"base":{},"base_semantic_revision":3,"changes":{},"kind":"transaction.update","transaction_id":"T1","v":2}`, ReasonUnsupported},
		{"delete v2", `{"kind":"transaction.delete","v":2}`, ReasonUnsupported},
		{"review v3", `{"kind":"transaction.review","v":3}`, ReasonUnsupported},
		// change_invalid
		{"empty changes", update(`{}`, `{}`), ReasonChangeInvalid},
		{"partial account group", update(`{"account_id":"A1"}`, `{"account_id":"A2"}`), ReasonChangeInvalid},
		{"partial money group", update(`{"type":"expense"}`, `{"type":"income"}`), ReasonChangeInvalid},
		{"base members differ", update(`{"note":null}`, `{"tag_ids":[]}`), ReasonChangeInvalid},
		{"base payee_name", update(`{"amount_minor":1,"category_id":"C1","payee_id":null,"payee_name":"X","split_legs":[],"to_account_id":null,"to_amount_minor":null,"to_currency":null,"type":"expense"}`, moneyNew), ReasonChangeInvalid},
		{"no-op", update(`{"note":"x"}`, `{"note":"x"}`), ReasonChangeInvalid},
		{"no-op: tags reordered", update(`{"tag_ids":["a","b"]}`, `{"tag_ids":["b","a"]}`), ReasonChangeInvalid},
		{"change to transfer", update(moneyBase, `{"amount_minor":1250,"category_id":null,"payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"A2","to_amount_minor":1250,"to_currency":"EUR","type":"transfer"}`), ReasonChangeInvalid},
		{"change from transfer", update(`{"amount_minor":1250,"category_id":null,"payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"A2","to_amount_minor":1250,"to_currency":"EUR","type":"transfer"}`, moneyNew), ReasonChangeInvalid},
		// amount_invalid, split_invalid, transfer_invalid
		{"amount zero", update(moneyBase, withMoney(t, map[string]any{"amount_minor": 0, "payee_name": nil})), ReasonAmountInvalid},
		{"category with legs", update(moneyBase, withMoney(t, map[string]any{"split_legs": []any{map[string]any{"amount_minor": 1250, "category_id": "C3", "note": nil}, map[string]any{"amount_minor": 1, "category_id": "C4", "note": nil}}})), ReasonSplitInvalid},
		{"expense with no category", update(moneyBase, withMoney(t, map[string]any{"category_id": nil})), ReasonSplitInvalid},
		{"transfer with a payee", update(withTransfer(`"payee_name":null`), withTransfer(`"payee_name":"P"`)), ReasonTransferInvalid},
		{"account and to_account equal", update(`{"account_id":"A1","amount_minor":5,"category_id":null,"currency":"EUR","payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"A2","to_amount_minor":5,"to_currency":"EUR","type":"transfer"}`, `{"account_id":"A2","amount_minor":5,"category_id":null,"currency":"EUR","payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"A2","to_amount_minor":5,"to_currency":"EUR","type":"transfer"}`), ReasonTransferInvalid},
		// text_invalid, date_invalid
		{"non-NFC note", update(`{"note":null}`, `{"note":"Café"}`), ReasonTextInvalid},
		{"blank payee name", update(moneyBase, withMoney(t, map[string]any{"payee_name": "  "})), ReasonTextInvalid},
		{"impossible date", update(`{"transaction_date":"2026-11-01"}`, `{"transaction_date":"2026-02-30"}`), ReasonDateInvalid},
	}
	reached := map[string]bool{}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := DecodeProposal([]byte(tt.input))
			if got := Reason(err); got != tt.reason {
				t.Fatalf("reason %q (%v), want %q", got, err, tt.reason)
			}
			reached[tt.reason] = true
		})
	}
	for _, r := range []string{ReasonMalformed, ReasonUnsupported, ReasonChangeInvalid, ReasonAmountInvalid, ReasonSplitInvalid, ReasonTransferInvalid, ReasonTextInvalid, ReasonDateInvalid} {
		if !reached[r] {
			t.Errorf("no test reaches %s", r)
		}
	}
}

func withTransfer(extra string) string {
	return `{"amount_minor":5,"category_id":null,"payee_id":null,` + extra + `,"split_legs":[],` +
		`"to_account_id":"A2","to_amount_minor":5,"to_currency":"USD","type":"transfer"}`
}

func legs(n int) string {
	out := ""
	for i := range n {
		if i > 0 {
			out += ","
		}
		out += `{"amount_minor":1,"category_id":"C` + string(rune('A'+i)) + `","note":null}`
	}

	return out
}

// TestChangeCrossGroupRules: rules that need another group apply only when it is in changes.
func TestChangeCrossGroupRules(t *testing.T) {
	transfer := func(account, toAmount string) string {
		money := `"amount_minor":5,"category_id":null,"payee_id":null,"payee_name":null,"split_legs":[],"to_account_id":"A2","to_amount_minor":` +
			toAmount + `,"to_currency":"EUR","type":"transfer"`
		return `{` + account + money + `}`
	}
	// Money alone: the account group is absent, so the same-currency amount rule is left to the phone.
	if _, err := DecodeProposal([]byte(update(transfer(``, `5`), transfer(``, `6`)))); err != nil {
		t.Errorf("money group alone: %v", err)
	}
	// With the account group the rule applies.
	withAccount := func(to string) string { return transfer(`"account_id":"A1","currency":"EUR",`, to) }
	_, err := DecodeProposal([]byte(update(withAccount(`5`), withAccount(`6`))))
	if Reason(err) != ReasonTransferInvalid {
		t.Errorf("account group present: %v", err)
	}
}

func TestDecodeProposalKeepsPhase2(t *testing.T) {
	var f struct {
		Cases []struct {
			Name   string `json:"name"`
			Input  string `json:"input"`
			Expect struct {
				OK     bool   `json:"ok"`
				Reason string `json:"reason"`
			} `json:"expect"`
		} `json:"cases"`
	}
	loadVector(t, "proposal-v1.json", &f)
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			d, err := DecodeProposal([]byte(c.Input))
			if c.Expect.OK {
				if err != nil || d.Create == nil {
					t.Fatalf("rejected: %v", err)
				}

				return
			}
			if got := Reason(err); got != c.Expect.Reason {
				t.Errorf("reason %q, want %q", got, c.Expect.Reason)
			}
		})
	}
}

// TestProposalChangesVectors reads proposal-changes-v1.json on its own (it does not call the generator).
func TestProposalChangesVectors(t *testing.T) {
	var f struct {
		Cases []struct {
			Name   string `json:"name"`
			Input  string `json:"input"`
			Expect struct {
				OK        bool   `json:"ok"`
				Kind      string `json:"kind"`
				Canonical *bool  `json:"canonical"`
				Reason    string `json:"reason"`
				Code      string `json:"code"`
			} `json:"expect"`
		} `json:"cases"`
	}
	loadVector(t, "proposal-changes-v1.json", &f)
	if len(f.Cases) < 90 {
		t.Fatalf("%d cases", len(f.Cases))
	}
	reasons := map[string]int{}
	kinds := map[string]int{}
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			d, err := DecodeProposal([]byte(c.Input))
			if c.Expect.OK {
				if err != nil {
					t.Fatalf("rejected: %v", err)
				}
				kinds[d.Kind]++
				if d.Kind != c.Expect.Kind {
					t.Errorf("kind %q, want %q", d.Kind, c.Expect.Kind)
				}
				var again []byte
				switch {
				case d.Update != nil:
					again = MarshalUpdate(*d.Update)
				case d.Delete != nil:
					again = MarshalDelete(*d.Delete)
				case d.Review != nil:
					again = MarshalReview(*d.Review)
				default:
					t.Fatal("no decoded value")
				}
				if (string(again) == c.Input) != *c.Expect.Canonical {
					t.Errorf("canonical = %v, vector says %v", string(again) == c.Input, *c.Expect.Canonical)
				}

				return
			}
			reasons[c.Expect.Reason]++
			if got := Reason(err); got != c.Expect.Reason || specenc.CodeOf(err) != c.Expect.Code {
				t.Fatalf("reason = %q (%v), want %q", got, err, c.Expect.Reason)
			}
		})
	}
	for _, r := range []string{ReasonMalformed, ReasonUnsupported, ReasonChangeInvalid, ReasonAmountInvalid, ReasonSplitInvalid, ReasonTransferInvalid, ReasonTextInvalid, ReasonDateInvalid} {
		if reasons[r] < 2 {
			t.Errorf("only %d cases for %s", reasons[r], r)
		}
	}
	if kinds[KindUpdate] < 10 || kinds[KindDelete] < 1 || kinds[KindReview] < 2 {
		t.Errorf("valid cases by kind: %v", kinds)
	}
}
