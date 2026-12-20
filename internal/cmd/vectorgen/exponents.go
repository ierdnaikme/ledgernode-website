package main

import (
	"sort"

	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

type exponentCase struct {
	Currency string `json:"currency"`
	Exponent int    `json:"exponent"`
}

// buildExponents lists every currency whose exponent is not 2 (the table of spec/inbox.md part 3)
// and some that are, from the reference function.
func buildExponents() any {
	special := []string{
		"BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
		"BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND", "CLF",
	}
	sort.Strings(special)
	codes := append(special, "EUR", "USD", "GBP", "RON", "CHF", "XXX", "ZZZ")
	var cases []exponentCase
	for _, c := range codes {
		e, ok := proposal.MinorUnitExponent(c)
		if !ok {
			panic("vectorgen: bad currency " + c)
		}
		cases = append(cases, exponentCase{c, e})
	}

	return map[string]any{
		"description": "Minor-unit exponents (spec/inbox.md, part 3): the app's table, not Intl's CLDR digits. cases lists every code with exponent 0, 3 or 4, and some with 2 (EUR, USD, GBP, RON, CHF, and XXX and ZZZ for codes the table does not name: every other code is 2). A reader must give each listed code its exponent. invalid lists texts that are not currency codes: a reader rejects them.",
		"cases":       cases,
		"invalid":     []string{"", "eur", "EU", "EURO", "E1R", "EUR ", "€"},
	}
}
