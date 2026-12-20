package proposal

import "regexp"

var (
	zeroExponent  = setOf("BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF")
	threeExponent = setOf("BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND")
	fourExponent  = setOf("CLF")
	currencyCode  = regexp.MustCompile(`^[A-Z]{3}$`)
)

func setOf(codes ...string) map[string]bool {
	set := make(map[string]bool, len(codes))
	for _, c := range codes {
		set[c] = true
	}

	return set
}

// MinorUnitExponent returns the number of decimal digits of a currency's minor unit, by the table
// of spec/inbox.md part 3 (the app's table, not Intl's CLDR digits). It is false for text that is
// not three upper-case ASCII letters.
func MinorUnitExponent(currency string) (int, bool) {
	switch {
	case !currencyCode.MatchString(currency):
		return 0, false
	case zeroExponent[currency]:
		return 0, true
	case threeExponent[currency]:
		return 3, true
	case fourExponent[currency]:
		return 4, true
	default:
		return 2, true
	}
}
