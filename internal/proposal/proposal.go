// Package proposal implements spec/inbox.md part 2: the proposal content of an inbox item, its strict
// decoding and its structural rules. It has no ledger checks (part 4 belongs to the phone). It
// imports golang.org/x/text for the NFC check, so it is never linked into lnweb: the server reads
// nothing inside an item (D1). A test in cmd/lnweb keeps it out.
package proposal

import (
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// The only proposal kind and version of Phase 2.
const (
	Kind    = "transaction.create"
	Version = 1
)

// Limits of spec/inbox.md section 2.
const (
	MinLegs        = 2
	MaxLegs        = 20
	MaxTags        = 20
	MaxPayeeName   = 200 // Unicode scalar values
	MaxNote        = 400 // Unicode scalar values
	maxRowKeyBytes = 128
)

// Transaction types.
const (
	TypeExpense  = "expense"
	TypeIncome   = "income"
	TypeTransfer = "transfer"
	TypeRefund   = "refund"
)

// Structural reasons of spec/inbox.md section 2.4. The error code of a rejection is
// "proposal." followed by the reason.
const (
	ReasonMalformed       = "malformed"
	ReasonUnsupported     = "unsupported"
	ReasonAmountInvalid   = "amount_invalid"
	ReasonSplitInvalid    = "split_invalid"
	ReasonTransferInvalid = "transfer_invalid"
	ReasonTextInvalid     = "text_invalid"
	ReasonDateInvalid     = "date_invalid"

	codePrefix = "proposal."
)

// Code returns the error code of a reason, for example "proposal.malformed".
func Code(reason string) string { return codePrefix + reason }

// Reason returns the structural reason of a rejection, or "" if err is not one.
func Reason(err error) string {
	code, ok := strings.CutPrefix(specenc.CodeOf(err), codePrefix)
	if !ok {
		return ""
	}

	return code
}

func reject(reason, format string, args ...any) error {
	return specenc.Errorf(Code(reason), format, args...)
}

// Leg is one leg of a split.
type Leg struct {
	AmountMinor int64
	CategoryID  string
	Note        *string
}

// Transaction is the new transaction a proposal describes. Nullable members are nil pointers.
type Transaction struct {
	AccountID       string
	AmountMinor     int64
	CategoryID      *string
	Currency        string
	Note            *string
	PayeeID         *string
	PayeeName       *string
	SplitLegs       []Leg
	TagIDs          []string
	ToAccountID     *string
	ToAmountMinor   *int64
	ToCurrency      *string
	TransactionDate string
	Type            string
}

// Proposal is a decoded proposal. Transaction is nil when the kind or version is unsupported,
// because Decode does not look inside such a proposal.
type Proposal struct {
	Kind        string
	V           int64
	Transaction *Transaction
}

var (
	kindFormat     = regexp.MustCompile(`^[a-z0-9.]{1,64}$`)
	currencyFormat = regexp.MustCompile(`^[A-Z]{3}$`)
	dateFormat     = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)
	topMembers     = []string{"kind", "transaction", "v"}
	txMembers      = []string{
		"account_id", "amount_minor", "category_id", "currency", "note", "payee_id", "payee_name", "split_legs",
		"tag_ids", "to_account_id", "to_amount_minor", "to_currency", "transaction_date", "type",
	}
	legMembers = []string{"amount_minor", "category_id", "note"}
)

// Decode runs step 7 of the item validation order: it parses the plaintext of an item strictly
// (duplicate, unknown and missing members and trailing data are rejected) and applies the
// structural reasons in the order of spec/inbox.md section 2.4. The first failure wins. A rejection
// is a *specenc.Error whose code is "proposal." plus the reason. For an unsupported kind or version
// the returned Proposal carries the kind and version and no Transaction, next to the error.
func Decode(data []byte) (*Proposal, error) {
	v, err := specenc.ParseJSON(data)
	if err != nil || v.Kind != specenc.Object || v.HasDuplicates() || hasUnpairedSurrogate(data) {
		return nil, reject(ReasonMalformed, "not one strict JSON object")
	}

	return decodeCreate(v)
}

// decodeCreate is Decode after the parsing.
func decodeCreate(v specenc.Value) (*Proposal, error) {
	if !v.HasExactly(topMembers...) {
		return nil, reject(ReasonMalformed, "wrong member set")
	}
	p := &Proposal{}
	var ok bool
	if p.Kind, ok = v.StringMember("kind"); !ok || !kindFormat.MatchString(p.Kind) {
		return nil, reject(ReasonMalformed, "kind")
	}
	if p.V, ok = v.IntMember("v", 1, specenc.MaxIntegerMagnitude); !ok {
		return nil, reject(ReasonMalformed, "v")
	}
	body, _ := v.Get("transaction")
	if body.Kind != specenc.Object {
		return nil, reject(ReasonMalformed, "transaction is not an object")
	}
	if p.Kind != Kind || p.V != Version {
		return p, reject(ReasonUnsupported, "kind %q, v %d", p.Kind, p.V)
	}
	tx, err := readTransaction(body)
	if err != nil {
		return nil, err
	}
	if err := checkStructure(tx); err != nil {
		return nil, err
	}
	p.Transaction = tx

	return p, nil
}

func malformed(format string, args ...any) error { return reject(ReasonMalformed, format, args...) }

// validRowKey reports whether s is mirror row-key text: 1 to 128 bytes of printable ASCII.
func validRowKey(s string) bool {
	if len(s) < 1 || len(s) > maxRowKeyBytes {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7E {
			return false
		}
	}

	return true
}

func rowKey(v specenc.Value, name string) (string, bool) {
	s, ok := v.StringMember(name)

	return s, ok && validRowKey(s)
}

// nullable reads a member that is null or accepted by read. It returns nil for null.
func nullable[T any](v specenc.Value, name string, read func(specenc.Value, string) (T, bool)) (*T, bool) {
	if m, _ := v.Get(name); m.Kind == specenc.Null {
		return nil, true
	}
	x, ok := read(v, name)
	if !ok {
		return nil, false
	}

	return &x, true
}

func safeInt(v specenc.Value, name string) (int64, bool) {
	return v.IntMember(name, -specenc.MaxIntegerMagnitude, specenc.MaxIntegerMagnitude)
}

func currency(v specenc.Value, name string) (string, bool) {
	s, ok := v.StringMember(name)

	return s, ok && currencyFormat.MatchString(s)
}

// readTransaction checks the shape of the transaction object: the member set, the JSON types and
// the formats that belong to step 1 (malformed).
func readTransaction(v specenc.Value) (*Transaction, error) {
	if !v.HasExactly(txMembers...) {
		return nil, malformed("transaction: wrong member set")
	}
	var tx Transaction
	var ok bool
	if tx.Type, ok = v.StringMember("type"); !ok || !validType(tx.Type) {
		return nil, malformed("type")
	}
	if tx.TransactionDate, ok = v.StringMember("transaction_date"); !ok {
		return nil, malformed("transaction_date")
	}
	if tx.AmountMinor, ok = safeInt(v, "amount_minor"); !ok {
		return nil, malformed("amount_minor")
	}
	if tx.Currency, ok = currency(v, "currency"); !ok {
		return nil, malformed("currency")
	}
	if tx.AccountID, ok = rowKey(v, "account_id"); !ok {
		return nil, malformed("account_id")
	}
	var err error
	if tx.ToAccountID, err = readNullable(v, "to_account_id", rowKey); err != nil {
		return nil, err
	}
	if tx.ToAmountMinor, err = readNullable(v, "to_amount_minor", safeInt); err != nil {
		return nil, err
	}
	if tx.ToCurrency, err = readNullable(v, "to_currency", currency); err != nil {
		return nil, err
	}
	if tx.CategoryID, err = readNullable(v, "category_id", rowKey); err != nil {
		return nil, err
	}
	if tx.PayeeID, err = readNullable(v, "payee_id", rowKey); err != nil {
		return nil, err
	}
	if tx.PayeeName, err = readNullable(v, "payee_name", stringMember); err != nil {
		return nil, err
	}
	if tx.Note, err = readNullable(v, "note", stringMember); err != nil {
		return nil, err
	}
	if tx.PayeeID != nil && tx.PayeeName != nil {
		return nil, malformed("both payee_id and payee_name")
	}
	if tx.TagIDs, err = readTags(v); err != nil {
		return nil, err
	}
	if tx.SplitLegs, err = readLegs(v); err != nil {
		return nil, err
	}

	return &tx, nil
}

func stringMember(v specenc.Value, name string) (string, bool) { return v.StringMember(name) }

func readNullable[T any](v specenc.Value, name string, read func(specenc.Value, string) (T, bool)) (*T, error) {
	x, ok := nullable(v, name, read)
	if !ok {
		return nil, malformed("%s", name)
	}

	return x, nil
}

func validType(t string) bool {
	return t == TypeExpense || t == TypeIncome || t == TypeTransfer || t == TypeRefund
}

func readTags(v specenc.Value) ([]string, error) {
	arr, _ := v.Get("tag_ids")
	if arr.Kind != specenc.Array || len(arr.Arr) > MaxTags {
		return nil, malformed("tag_ids")
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(arr.Arr))
	for i, e := range arr.Arr {
		key := e.Str
		if e.Kind != specenc.String || !validRowKey(key) || seen[key] {
			return nil, malformed("tag_ids[%d]", i)
		}
		seen[key] = true
		out = append(out, key)
	}

	return out, nil
}

func readLegs(v specenc.Value) ([]Leg, error) {
	arr, _ := v.Get("split_legs")
	if arr.Kind != specenc.Array {
		return nil, malformed("split_legs is not an array")
	}
	out := make([]Leg, 0, len(arr.Arr))
	for i, e := range arr.Arr {
		if !e.HasExactly(legMembers...) {
			return nil, malformed("split_legs[%d]: wrong member set", i)
		}
		var leg Leg
		var ok bool
		var err error
		if leg.AmountMinor, ok = safeInt(e, "amount_minor"); !ok {
			return nil, malformed("split_legs[%d].amount_minor", i)
		}
		if leg.CategoryID, ok = rowKey(e, "category_id"); !ok {
			return nil, malformed("split_legs[%d].category_id", i)
		}
		if leg.Note, err = readNullable(e, "note", stringMember); err != nil {
			return nil, malformed("split_legs[%d].note", i)
		}
		out = append(out, leg)
	}

	return out, nil
}

// checkStructure applies reasons 3 to 7 of section 2.4, in order, to a transaction of valid shape.
func checkStructure(tx *Transaction) error {
	if err := checkAmounts(tx); err != nil {
		return err
	}
	if err := checkSplit(tx); err != nil {
		return err
	}
	if err := checkTransfer(tx); err != nil {
		return err
	}
	if err := checkText(tx); err != nil {
		return err
	}

	return checkDate(tx.TransactionDate)
}

func checkAmounts(tx *Transaction) error {
	if tx.AmountMinor < 1 || tx.ToAmountMinor != nil && *tx.ToAmountMinor < 1 {
		return reject(ReasonAmountInvalid, "amount below 1")
	}
	for i, leg := range tx.SplitLegs {
		if leg.AmountMinor < 1 {
			return reject(ReasonAmountInvalid, "split_legs[%d].amount_minor below 1", i)
		}
	}

	return nil
}

func checkSplit(tx *Transaction) error {
	hasCategory, hasLegs := tx.CategoryID != nil, len(tx.SplitLegs) > 0
	switch tx.Type {
	case TypeExpense, TypeIncome:
		if hasCategory == hasLegs {
			return reject(ReasonSplitInvalid, "want exactly one of category_id and split_legs")
		}
	case TypeRefund:
		if !hasCategory || hasLegs {
			return reject(ReasonSplitInvalid, "a refund wants a category and no legs")
		}
	default:
		return nil // a transfer's category and legs are transfer_invalid
	}
	if !hasLegs {
		return nil
	}
	if n := len(tx.SplitLegs); n < MinLegs || n > MaxLegs {
		return reject(ReasonSplitInvalid, "%d legs, want %d to %d", n, MinLegs, MaxLegs)
	}
	var sum int64
	seen := map[string]bool{}
	for _, leg := range tx.SplitLegs {
		if seen[leg.CategoryID] {
			return reject(ReasonSplitInvalid, "repeated leg category")
		}
		seen[leg.CategoryID] = true
		sum += leg.AmountMinor // at most 20 legs of at most 2^53 - 1 each cannot overflow
		if sum > tx.AmountMinor {
			break
		}
	}
	if sum != tx.AmountMinor {
		return reject(ReasonSplitInvalid, "legs do not sum to amount_minor")
	}

	return nil
}

func checkTransfer(tx *Transaction) error {
	hasTo := tx.ToAccountID != nil || tx.ToAmountMinor != nil || tx.ToCurrency != nil
	if tx.Type != TypeTransfer {
		if hasTo {
			return reject(ReasonTransferInvalid, "to_* members on a %s", tx.Type)
		}

		return nil
	}
	switch {
	case tx.ToAccountID == nil || tx.ToAmountMinor == nil || tx.ToCurrency == nil:
		return reject(ReasonTransferInvalid, "a transfer wants to_account_id, to_amount_minor and to_currency")
	case *tx.ToAccountID == tx.AccountID:
		return reject(ReasonTransferInvalid, "to_account_id equals account_id")
	case tx.CategoryID != nil || len(tx.SplitLegs) > 0 || tx.PayeeID != nil || tx.PayeeName != nil:
		return reject(ReasonTransferInvalid, "a transfer has no category, legs or payee")
	case *tx.ToCurrency == tx.Currency && *tx.ToAmountMinor != tx.AmountMinor:
		return reject(ReasonTransferInvalid, "same-currency transfer with two amounts")
	}

	return nil
}

func checkText(tx *Transaction) error {
	if tx.PayeeName != nil && !validText(*tx.PayeeName, MaxPayeeName) {
		return reject(ReasonTextInvalid, "payee_name")
	}
	if tx.Note != nil && !validText(*tx.Note, MaxNote) {
		return reject(ReasonTextInvalid, "note")
	}
	for i, leg := range tx.SplitLegs {
		if leg.Note != nil && !validText(*leg.Note, MaxNote) {
			return reject(ReasonTextInvalid, "split_legs[%d].note", i)
		}
	}

	return nil
}

// validText applies the cross-language text rules of section 2.3: NFC, no C0, DEL or C1 control,
// no bidi embedding, override or isolate, not blank, and at most limit Unicode scalar values.
func validText(s string, limit int) bool {
	if utf8.RuneCountInString(s) > limit || !norm.NFC.IsNormalString(s) {
		return false
	}
	blank := true
	for _, r := range s {
		switch {
		case r <= 0x1F, r >= 0x7F && r <= 0x9F, r >= 0x202A && r <= 0x202E, r >= 0x2066 && r <= 0x2069:
			return false
		case !unicode.IsSpace(r):
			blank = false
		}
	}

	return !blank
}

// checkDate requires YYYY-MM-DD, a valid Gregorian date, with a year from 0001 to 9999.
func checkDate(s string) error {
	if !dateFormat.MatchString(s) || strings.HasPrefix(s, "0000") {
		return reject(ReasonDateInvalid, "transaction_date")
	}
	if _, err := time.Parse(time.DateOnly, s); err != nil {
		return reject(ReasonDateInvalid, "transaction_date")
	}

	return nil
}

// hasUnpairedSurrogate scans JSON text that ParseJSON has accepted for a \uD800 to \uDFFF escape
// without its partner. ParseJSON turns such an escape into U+FFFD, which Swift and the browser do
// not do, so the spec makes it malformed (section 2.1). Only proposals need this strictness, which
// is why it is a scan here and not an option of the shared parser.
func hasUnpairedSurrogate(data []byte) bool {
	escape := func(i int) (rune, bool) { // the \uXXXX escape that starts at i
		if i+6 > len(data) || data[i] != '\\' || data[i+1] != 'u' {
			return 0, false
		}
		n, err := strconv.ParseUint(string(data[i+2:i+6]), 16, 16)

		return rune(n), err == nil
	}
	for i := 0; i < len(data); i++ {
		if data[i] != '\\' {
			continue
		}
		r, ok := escape(i)
		switch {
		case !ok: // another escape: skip its second byte, so \\u is not read as \u
			i++
		case r >= 0xDC00 && r <= 0xDFFF:
			return true
		case r >= 0xD800 && r <= 0xDBFF:
			low, ok := escape(i + 6)
			if !ok || low < 0xDC00 || low > 0xDFFF {
				return true
			}
			i += 11
		default:
			i += 5
		}
	}

	return false
}
