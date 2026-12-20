package proposal

import (
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Marshal writes the proposal as compact JSON with members in ASCII order, building the bytes by
// hand like the browser does. It does not validate: Decode does. A proposal with a nil Transaction
// writes an empty transaction object.
func Marshal(p Proposal) []byte {
	tx := []byte("{}")
	if p.Transaction != nil {
		tx = marshalTransaction(*p.Transaction)
	}

	return new(specenc.ObjectBuilder).
		Raw("kind", quoted(p.Kind)).
		Raw("transaction", tx).
		Int("v", p.V).Bytes()
}

func marshalTransaction(t Transaction) []byte {
	legs := []byte{'['}
	for i, leg := range t.SplitLegs {
		if i > 0 {
			legs = append(legs, ',')
		}
		b := new(specenc.ObjectBuilder).Int("amount_minor", leg.AmountMinor).Raw("category_id", quoted(leg.CategoryID))
		legs = append(legs, optional(b, "note", leg.Note).Bytes()...)
	}
	legs = append(legs, ']')
	tags := []byte{'['}
	for i, tag := range t.TagIDs {
		if i > 0 {
			tags = append(tags, ',')
		}
		tags = append(tags, quoted(tag)...)
	}
	tags = append(tags, ']')

	b := new(specenc.ObjectBuilder).Raw("account_id", quoted(t.AccountID)).Int("amount_minor", t.AmountMinor)
	b = optional(b, "category_id", t.CategoryID).Raw("currency", quoted(t.Currency))
	b = optional(b, "note", t.Note)
	b = optional(b, "payee_id", t.PayeeID)
	b = optional(b, "payee_name", t.PayeeName).Raw("split_legs", legs).Raw("tag_ids", tags)
	b = optional(b, "to_account_id", t.ToAccountID)
	if t.ToAmountMinor == nil {
		b.Raw("to_amount_minor", []byte("null"))
	} else {
		b.Int("to_amount_minor", *t.ToAmountMinor)
	}
	b = optional(b, "to_currency", t.ToCurrency)

	return b.Raw("transaction_date", quoted(t.TransactionDate)).Raw("type", quoted(t.Type)).Bytes()
}

// optional adds a string member, or null for a nil pointer.
func optional(b *specenc.ObjectBuilder, name string, s *string) *specenc.ObjectBuilder {
	if s == nil {
		return b.Raw(name, []byte("null"))
	}

	return b.Raw(name, quoted(*s))
}

// quoted is a JSON string with only the escapes JSON requires, as the browser's JSON.stringify
// writes it. specenc.JSONString (Go's encoder) also escapes U+2028 and U+2029, which JSON does not
// require, so those two are written raw here. Only the proposal builder differs: the Phase 1
// callers of JSONString keep their bytes.
func quoted(s string) []byte {
	var out strings.Builder
	for len(s) > 0 {
		cut := strings.IndexAny(s, "\u2028\u2029")
		if cut < 0 {
			cut = len(s)
		}
		if cut > 0 {
			out.WriteString(encoded(s[:cut]))
		}
		if cut == len(s) {
			break
		}
		out.WriteString(s[cut : cut+3]) // U+2028 and U+2029 are three bytes in UTF-8
		s = s[cut+3:]
	}

	return []byte(`"` + out.String() + `"`)
}

// encoded is JSONString without its quotes.
func encoded(s string) string {
	text := specenc.JSONString(s)

	return text[1 : len(text)-1]
}
