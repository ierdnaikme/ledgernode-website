package mirrorschema

import (
	"regexp"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Error codes of spec/mirror.md.
const (
	CodeMalformed  = "mirror.malformed"
	CodeConstraint = "mirror.constraint"
)

var (
	currencyPattern = regexp.MustCompile(`^[A-Z]{3}$`)
	monthPattern    = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)
	languages       = map[string]bool{"en": true, "fr": true, "de": true, "pt": true, "ro": true}
)

// Content is validated mirror content. Rows hold values in column order: string, int64 or nil.
type Content struct {
	BaseCurrency      string
	InterfaceLanguage string
	Anchors           Anchors
	// Inbox is the 1.2 inbox member. It is nil for content of minor 0 or 1, and when this reader
	// ignores it because the envelope's minor is above the reader's.
	Inbox *Inbox
	// Tables holds only the tables this reader loads: those defined up to min(header minor, reader minor).
	Tables map[string][][]any
}

// Anchors are the phone's shipped anchors.
type Anchors struct {
	Months          []string
	AccountBalances []AccountBalance
	CategoryMonths  []CategoryMonth
}

// AccountBalance is one account_balances row.
type AccountBalance struct {
	AccountID    string
	BalanceMinor int64
	Currency     string
}

// CategoryMonth is one category_months row.
type CategoryMonth struct {
	CategoryID string
	Currency   string
	Month      string
	NetMinor   int64
}

func malformed(format string, args ...any) error {
	return specenc.Errorf(CodeMalformed, format, args...)
}

// Parse validates mirror content under the minor rule. headerMinor is the envelope's
// mirror_schema_minor and readerMinor the highest minor the caller reads. With headerMinor <=
// readerMinor the content must have exactly the members of headerMinor. With headerMinor >
// readerMinor the members up to readerMinor are required and strict, and anything else at the top
// level or in tables is ignored. It reports the first failure: the top level first, then the
// tables in spec order.
func Parse(data []byte, headerMinor, readerMinor int) (*Content, error) {
	v, err := specenc.ParseJSON(data)
	if err != nil || v.Kind != specenc.Object || v.HasDuplicates() {
		return nil, malformed("not one strict JSON object")
	}
	exact := headerMinor <= readerMinor
	minor := min(headerMinor, readerMinor)
	top := []string{"anchors", "base_currency", "interface_language", "tables"}
	if minor >= 2 {
		top = append(top, "inbox")
	}
	if err := checkMembers(v, exact, top, "top level"); err != nil {
		return nil, err
	}
	c := &Content{Tables: map[string][][]any{}}
	if err := readScalars(v, c); err != nil {
		return nil, err
	}
	if minor >= 2 {
		inbox, _ := v.Get("inbox")
		if c.Inbox, err = readInbox(inbox); err != nil {
			return nil, err
		}
	}
	tv, _ := v.Get("tables")
	if tv.Kind != specenc.Object {
		return nil, malformed("tables is not an object")
	}
	var names []string
	for _, t := range TablesFor(minor) {
		names = append(names, t.Name)
	}
	if err := checkMembers(tv, exact, names, "tables"); err != nil {
		return nil, err
	}
	for _, t := range TablesFor(minor) {
		rows, _ := tv.Get(t.Name)
		parsed, err := parseRows(t, rows)
		if err != nil {
			return nil, err
		}
		c.Tables[t.Name] = parsed
	}

	return c, nil
}

// checkMembers requires the names, and with exact also forbids any other member.
func checkMembers(v specenc.Value, exact bool, names []string, where string) error {
	if exact {
		if !v.HasExactly(names...) {
			return malformed("%s: wrong member set", where)
		}

		return nil
	}
	for _, n := range names {
		if _, ok := v.Get(n); !ok {
			return malformed("%s: missing %s", where, n)
		}
	}

	return nil
}

func readScalars(v specenc.Value, c *Content) error {
	bc, _ := v.Get("base_currency")
	if bc.Kind != specenc.String || !currencyPattern.MatchString(bc.Str) {
		return malformed("base_currency")
	}
	c.BaseCurrency = bc.Str
	lang, _ := v.Get("interface_language")
	if lang.Kind != specenc.String || !languages[lang.Str] {
		return malformed("interface_language")
	}
	c.InterfaceLanguage = lang.Str
	a, _ := v.Get("anchors")

	return readAnchors(a, &c.Anchors)
}

func str(v specenc.Value, name string) (string, bool) {
	m, _ := v.Get(name)

	return m.Str, m.Kind == specenc.String
}

func readAnchors(a specenc.Value, out *Anchors) error {
	if a.Kind != specenc.Object || !a.HasExactly("account_balances", "category_months", "months") {
		return malformed("anchors: wrong member set")
	}
	months, _ := a.Get("months")
	if months.Kind != specenc.Array || len(months.Arr) != 4 {
		return malformed("anchors.months: want exactly 4 months")
	}
	for i, m := range months.Arr {
		if m.Kind != specenc.String || !monthPattern.MatchString(m.Str) || i > 0 && m.Str <= months.Arr[i-1].Str {
			return malformed("anchors.months[%d]", i)
		}
		out.Months = append(out.Months, m.Str)
	}
	balances, _ := a.Get("account_balances")
	if balances.Kind != specenc.Array {
		return malformed("anchors.account_balances is not an array")
	}
	for i, r := range balances.Arr {
		if r.Kind != specenc.Object || !r.HasExactly("account_id", "balance_minor", "currency") {
			return malformed("anchors.account_balances[%d]: wrong member set", i)
		}
		id, ok1 := str(r, "account_id")
		cur, ok2 := str(r, "currency")
		bm, _ := r.Get("balance_minor")
		bal, ok3 := bm.Int()
		if !ok1 || !ok2 || !ok3 || id == "" || !currencyPattern.MatchString(cur) {
			return malformed("anchors.account_balances[%d]: bad value", i)
		}
		out.AccountBalances = append(out.AccountBalances, AccountBalance{id, bal, cur})
	}
	cm, _ := a.Get("category_months")
	if cm.Kind != specenc.Array {
		return malformed("anchors.category_months is not an array")
	}
	for i, r := range cm.Arr {
		if r.Kind != specenc.Object || !r.HasExactly("category_id", "currency", "month", "net_minor") {
			return malformed("anchors.category_months[%d]: wrong member set", i)
		}
		id, ok1 := str(r, "category_id")
		cur, ok2 := str(r, "currency")
		month, ok3 := str(r, "month")
		nm, _ := r.Get("net_minor")
		net, ok4 := nm.Int()
		if !ok1 || !ok2 || !ok3 || !ok4 || id == "" || !currencyPattern.MatchString(cur) || !monthPattern.MatchString(month) {
			return malformed("anchors.category_months[%d]: bad value", i)
		}
		out.CategoryMonths = append(out.CategoryMonths, CategoryMonth{id, cur, month, net})
	}

	return nil
}

func parseRows(t Table, v specenc.Value) ([][]any, error) {
	if v.Kind != specenc.Array {
		return nil, malformed("%s is not an array", t.Name)
	}
	names := make([]string, len(t.Columns))
	for i, c := range t.Columns {
		names[i] = c.Name
	}
	rows := make([][]any, 0, len(v.Arr))
	for i, r := range v.Arr {
		if r.Kind != specenc.Object || !r.HasExactly(names...) {
			return nil, malformed("%s row %d: wrong member set", t.Name, i)
		}
		row := make([]any, len(t.Columns))
		for j, col := range t.Columns {
			m, _ := r.Get(col.Name)
			switch {
			case m.Kind == specenc.Null && col.Nullable:
				row[j] = nil
			case m.Kind == specenc.String && !col.Integer:
				row[j] = m.Str
			case m.Kind == specenc.Number && col.Integer:
				n, ok := m.Int()
				if !ok {
					return nil, malformed("%s row %d: %s is not a safe integer", t.Name, i, col.Name)
				}
				row[j] = n
			default:
				return nil, malformed("%s row %d: %s has the wrong type", t.Name, i, col.Name)
			}
		}
		rows = append(rows, row)
	}

	return rows, nil
}
