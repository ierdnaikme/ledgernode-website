package proposal

import (
	"reflect"
	"sort"
	"strconv"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// The proposal kinds of Phase 3 (spec/inbox.md part 6), all at version 1.
const (
	KindUpdate = "transaction.update"
	KindDelete = "transaction.delete"
	KindReview = "transaction.review"
)

// ReasonChangeInvalid is the structural reason of part 6.5 that only an update produces.
const ReasonChangeInvalid = "change_invalid"

// MaxDismiss is the most reasons one review answer dismisses.
const MaxDismiss = 3

// The member names of the three kinds and of an update's groups.
var (
	updateMembers = []string{"base", "base_semantic_revision", "changes", "kind", "transaction_id", "v"}
	deleteMembers = []string{"base_semantic_revision", "kind", "transaction_id", "v"}
	reviewMembers = []string{"dismiss", "kind", "transaction_id", "v"}

	dateGroup    = []string{"transaction_date"}
	accountGroup = []string{"account_id", "currency"}
	moneyGroup   = []string{
		"type", "amount_minor", "category_id", "split_legs", "payee_id", "payee_name", "to_account_id",
		"to_amount_minor", "to_currency",
	}
	noteGroup = []string{"note"}
	tagsGroup = []string{"tag_ids"}
	groups    = [][]string{dateGroup, accountGroup, moneyGroup, noteGroup, tagsGroup}

	dismissible = []string{"low_confidence_date", "missing_payee", "possible_duplicate"}
)

// AccountGroup is the account group of an update: the source account and its currency.
type AccountGroup struct {
	AccountID string
	Currency  string
}

// MoneyGroup is the money group: everything part 2.3's per-type table ties together.
type MoneyGroup struct {
	Type          string
	AmountMinor   int64
	CategoryID    *string
	SplitLegs     []Leg
	PayeeID       *string
	PayeeName     *string
	ToAccountID   *string
	ToAmountMinor *int64
	ToCurrency    *string
}

// NoteGroup is the note group.
type NoteGroup struct{ Note *string }

// TagsGroup is the tags group.
type TagsGroup struct{ TagIDs []string }

// Fields holds whole groups of an update's members. A nil group is absent.
type Fields struct {
	Date    *string // transaction_date
	Account *AccountGroup
	Money   *MoneyGroup
	Note    *NoteGroup
	Tags    *TagsGroup
}

// Update is a decoded transaction.update. Base holds the same groups as Changes.
type Update struct {
	TransactionID        string
	BaseSemanticRevision int64
	Changes              Fields
	Base                 Fields
}

// Delete is a decoded transaction.delete.
type Delete struct {
	TransactionID        string
	BaseSemanticRevision int64
}

// Review is a decoded transaction.review.
type Review struct {
	TransactionID string
	Dismiss       []string
}

// Decoded is a decoded proposal of any kind. Exactly one of Create, Update, Delete, Review and File
// is set after a successful decode. After an unsupported kind or version only Kind and V are set.
// For an inbox.withdraw, everything but Withdrawn describes the proposal inside it.
type Decoded struct {
	Kind   string
	V      int64
	Create *Transaction
	Update *Update
	Delete *Delete
	Review *Review
	File   *File
	// Withdrawn holds the item IDs of an inbox.withdraw, and is nil for every other kind.
	Withdrawn []string
}

// DecodeProposal runs step 7 of the item validation order for every kind of Phase 2 and Phase 3
// (spec/inbox.md parts 6.1 and 7.1): it parses the plaintext strictly, reads kind and v first, and
// then applies the kind's own rules and the structural reasons in the order of part 6.5 (7.1 for a
// file). An inbox.withdraw is opened to the proposal inside it (part 8). A rejection is a
// *specenc.Error with the code "proposal." plus the reason. For a pair outside these six, the
// behaviour is Decode's (Phase 2), so every proposal-v1.json case holds through either entry point.
func DecodeProposal(data []byte) (*Decoded, error) {
	v, err := specenc.ParseJSON(data)
	if err != nil || v.Kind != specenc.Object || v.HasDuplicates() || hasUnpairedSurrogate(data) {
		return nil, reject(ReasonMalformed, "not one strict JSON object")
	}
	if kind, ok := v.StringMember("kind"); ok && kind == KindWithdraw {
		return decodeWithdraw(v)
	}

	return decodeValue(v)
}

// decodeValue decodes a proposal of the five kinds that stand alone.
func decodeValue(v specenc.Value) (*Decoded, error) {
	d := &Decoded{}
	var err error
	var ok bool
	if d.Kind, ok = v.StringMember("kind"); !ok || !kindFormat.MatchString(d.Kind) {
		return nil, reject(ReasonMalformed, "kind")
	}
	if d.V, ok = v.IntMember("v", 1, specenc.MaxIntegerMagnitude); !ok {
		return nil, reject(ReasonMalformed, "v")
	}
	if d.V == Version {
		switch d.Kind {
		case KindUpdate:
			d.Update, err = decodeUpdate(v)
		case KindDelete:
			d.Delete, err = decodeDelete(v)
		case KindReview:
			d.Review, err = decodeReview(v)
		case KindFile:
			d.File, err = decodeFile(v)
		case Kind:
			var p *Proposal
			p, err = decodeCreate(v)
			if p != nil {
				d.Create = p.Transaction
			}
		default:
			return unsupported(v, d)
		}
		if err != nil {
			return nil, err
		}

		return d, nil
	}

	return unsupported(v, d)
}

// unsupported reports a pair outside the five. A known Phase 3 kind at another version is
// unsupported as soon as kind and v are read (parts 6.1 and 7.1). Any other pair keeps Phase 2's
// behaviour, which proposal-v1.json pins: the top level must still be exactly kind, transaction
// and v.
func unsupported(v specenc.Value, d *Decoded) (*Decoded, error) {
	if d.Kind == KindUpdate || d.Kind == KindDelete || d.Kind == KindReview || d.Kind == KindFile {
		return d, reject(ReasonUnsupported, "kind %q, v %d", d.Kind, d.V)
	}
	if _, err := decodeCreate(v); err != nil {
		return d, err
	}

	return d, reject(ReasonUnsupported, "kind %q, v %d", d.Kind, d.V)
}

func transactionID(v specenc.Value) (string, error) {
	id, ok := rowKey(v, "transaction_id")
	if !ok {
		return "", malformed("transaction_id")
	}

	return id, nil
}

func baseRevision(v specenc.Value) (int64, error) {
	n, ok := v.IntMember("base_semantic_revision", 0, specenc.MaxIntegerMagnitude)
	if !ok {
		return 0, malformed("base_semantic_revision")
	}

	return n, nil
}

func decodeDelete(v specenc.Value) (*Delete, error) {
	if !v.HasExactly(deleteMembers...) {
		return nil, malformed("wrong member set")
	}
	id, err := transactionID(v)
	if err != nil {
		return nil, err
	}
	n, err := baseRevision(v)
	if err != nil {
		return nil, err
	}

	return &Delete{TransactionID: id, BaseSemanticRevision: n}, nil
}

func decodeReview(v specenc.Value) (*Review, error) {
	if !v.HasExactly(reviewMembers...) {
		return nil, malformed("wrong member set")
	}
	id, err := transactionID(v)
	if err != nil {
		return nil, err
	}
	arr, _ := v.Get("dismiss")
	if arr.Kind != specenc.Array || len(arr.Arr) < 1 || len(arr.Arr) > MaxDismiss {
		return nil, malformed("dismiss")
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(arr.Arr))
	for i, e := range arr.Arr {
		if e.Kind != specenc.String || !contains(dismissible, e.Str) || seen[e.Str] {
			return nil, malformed("dismiss[%d]", i)
		}
		seen[e.Str] = true
		out = append(out, e.Str)
	}

	return &Review{TransactionID: id, Dismiss: out}, nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}

	return false
}

// partial is the members an update's changes or base object carries, with their values.
type partial struct {
	has map[string]bool
	tx  Transaction
}

func changeInvalid(format string, args ...any) error {
	return reject(ReasonChangeInvalid, format, args...)
}

func decodeUpdate(v specenc.Value) (*Update, error) {
	if !v.HasExactly(updateMembers...) {
		return nil, malformed("wrong member set")
	}
	id, err := transactionID(v)
	if err != nil {
		return nil, err
	}
	n, err := baseRevision(v)
	if err != nil {
		return nil, err
	}
	changesValue, _ := v.Get("changes")
	baseValue, _ := v.Get("base")
	changes, err := readPartial(changesValue, true)
	if err != nil {
		return nil, err
	}
	base, err := readPartial(baseValue, false)
	if err != nil {
		return nil, err
	}
	if err := checkChangeShape(changes, base); err != nil {
		return nil, err
	}
	u := &Update{TransactionID: id, BaseSemanticRevision: n, Changes: groupsOf(changes), Base: groupsOf(base)}
	if err := checkChangeStructure(u); err != nil {
		return nil, err
	}

	return u, nil
}

// readPartial reads the members of a changes or base object: the member names must be among the
// fourteen, and each value has the format of part 2.2. Only changes enforces "not both payee_id and
// payee_name", because base.payee_name is change_invalid when it is not null.
func readPartial(v specenc.Value, isChanges bool) (*partial, error) {
	if v.Kind != specenc.Object {
		return nil, malformed("changes or base is not an object")
	}
	p := &partial{has: map[string]bool{}}
	for _, m := range v.Members {
		if !contains(txMembers, m.Name) {
			return nil, malformed("unknown member %q", m.Name)
		}
		p.has[m.Name] = true
	}
	tx := &p.tx
	var ok bool
	var err error
	read := func(name string) bool { return p.has[name] }
	if read("type") {
		if tx.Type, ok = v.StringMember("type"); !ok || !validType(tx.Type) {
			return nil, malformed("type")
		}
	}
	if read("transaction_date") {
		if tx.TransactionDate, ok = v.StringMember("transaction_date"); !ok {
			return nil, malformed("transaction_date")
		}
	}
	if read("amount_minor") {
		if tx.AmountMinor, ok = safeInt(v, "amount_minor"); !ok {
			return nil, malformed("amount_minor")
		}
	}
	if read("currency") {
		if tx.Currency, ok = currency(v, "currency"); !ok {
			return nil, malformed("currency")
		}
	}
	if read("account_id") {
		if tx.AccountID, ok = rowKey(v, "account_id"); !ok {
			return nil, malformed("account_id")
		}
	}
	if err = readPartialNullables(v, p); err != nil {
		return nil, err
	}
	if isChanges && tx.PayeeID != nil && tx.PayeeName != nil {
		return nil, malformed("both payee_id and payee_name")
	}
	if read("tag_ids") {
		if tx.TagIDs, err = readTags(v); err != nil {
			return nil, err
		}
	}
	if read("split_legs") {
		if tx.SplitLegs, err = readLegs(v); err != nil {
			return nil, err
		}
		if !isChanges && len(tx.SplitLegs) > MaxLegs {
			return nil, malformed("base has more than %d legs", MaxLegs)
		}
	}

	return p, nil
}

func readPartialNullables(v specenc.Value, p *partial) error {
	tx := &p.tx
	var err error
	if p.has["to_account_id"] {
		if tx.ToAccountID, err = readNullable(v, "to_account_id", rowKey); err != nil {
			return err
		}
	}
	if p.has["to_amount_minor"] {
		if tx.ToAmountMinor, err = readNullable(v, "to_amount_minor", safeInt); err != nil {
			return err
		}
	}
	if p.has["to_currency"] {
		if tx.ToCurrency, err = readNullable(v, "to_currency", currency); err != nil {
			return err
		}
	}
	if p.has["category_id"] {
		if tx.CategoryID, err = readNullable(v, "category_id", rowKey); err != nil {
			return err
		}
	}
	if p.has["payee_id"] {
		if tx.PayeeID, err = readNullable(v, "payee_id", rowKey); err != nil {
			return err
		}
	}
	if p.has["payee_name"] {
		if tx.PayeeName, err = readNullable(v, "payee_name", stringMember); err != nil {
			return err
		}
	}
	if p.has["note"] {
		if tx.Note, err = readNullable(v, "note", stringMember); err != nil {
			return err
		}
	}

	return nil
}

// whole reports whether a set of member names is made of whole groups only.
func whole(has map[string]bool) bool {
	for _, g := range groups {
		n := 0
		for _, name := range g {
			if has[name] {
				n++
			}
		}
		if n != 0 && n != len(g) {
			return false
		}
	}

	return true
}

// checkChangeShape applies reason 3 of part 6.5, change_invalid, to everything but the type rule and
// the no-op, which need the groups.
func checkChangeShape(changes, base *partial) error {
	if len(changes.has) == 0 {
		return changeInvalid("changes is empty")
	}
	if !whole(changes.has) {
		return changeInvalid("changes holds part of a group")
	}
	if !reflect.DeepEqual(changes.has, base.has) {
		return changeInvalid("base members are not those of changes")
	}
	if base.tx.PayeeName != nil {
		return changeInvalid("base.payee_name is not null")
	}

	return nil
}

func groupsOf(p *partial) Fields {
	var f Fields
	tx := p.tx
	if p.has["transaction_date"] {
		f.Date = &tx.TransactionDate
	}
	if p.has["account_id"] {
		f.Account = &AccountGroup{AccountID: tx.AccountID, Currency: tx.Currency}
	}
	if p.has["type"] {
		f.Money = &MoneyGroup{
			Type: tx.Type, AmountMinor: tx.AmountMinor, CategoryID: tx.CategoryID, SplitLegs: tx.SplitLegs,
			PayeeID: tx.PayeeID, PayeeName: tx.PayeeName, ToAccountID: tx.ToAccountID,
			ToAmountMinor: tx.ToAmountMinor, ToCurrency: tx.ToCurrency,
		}
	}
	if p.has["note"] {
		f.Note = &NoteGroup{Note: tx.Note}
	}
	if p.has["tag_ids"] {
		f.Tags = &TagsGroup{TagIDs: tx.TagIDs}
	}

	return f
}

// checkChangeStructure applies the rest of change_invalid (the type rule and the no-op) and then
// reasons 4 to 8 of part 6.5 to the groups in changes.
func checkChangeStructure(u *Update) error {
	c, b := u.Changes, u.Base
	if c.Money != nil && c.Money.Type != b.Money.Type && (c.Money.Type == TypeTransfer || b.Money.Type == TypeTransfer) {
		return changeInvalid("a type change to or from transfer")
	}
	if sameFields(c, b) {
		return changeInvalid("changes equal base")
	}
	if c.Money != nil {
		tx := Transaction{
			Type: c.Money.Type, AmountMinor: c.Money.AmountMinor, CategoryID: c.Money.CategoryID,
			SplitLegs: c.Money.SplitLegs, PayeeID: c.Money.PayeeID, PayeeName: c.Money.PayeeName,
			ToAccountID: c.Money.ToAccountID, ToAmountMinor: c.Money.ToAmountMinor, ToCurrency: c.Money.ToCurrency,
		}
		if c.Account != nil { // the cross-group rules need the account group; otherwise the phone checks them
			tx.AccountID, tx.Currency = c.Account.AccountID, c.Account.Currency
		}
		if err := checkAmounts(&tx); err != nil {
			return err
		}
		if err := checkSplit(&tx); err != nil {
			return err
		}
		if err := checkTransfer(&tx); err != nil { // an empty AccountID or Currency never equals a to_* member
			return err
		}
	}
	text := Transaction{}
	if c.Money != nil {
		text.PayeeName, text.SplitLegs = c.Money.PayeeName, c.Money.SplitLegs
	}
	if c.Note != nil {
		text.Note = c.Note.Note
	}
	if err := checkText(&text); err != nil {
		return err
	}
	if c.Date != nil {
		return checkDate(*c.Date)
	}

	return nil
}

// sameFields compares two Fields with the same groups as JSON values, except that tags are sets.
func sameFields(a, b Fields) bool {
	if a.Tags != nil && b.Tags != nil {
		x, y := append([]string(nil), a.Tags.TagIDs...), append([]string(nil), b.Tags.TagIDs...)
		sort.Strings(x)
		sort.Strings(y)
		a.Tags, b.Tags = &TagsGroup{TagIDs: x}, &TagsGroup{TagIDs: y}
	}

	return reflect.DeepEqual(normalizeFields(a), normalizeFields(b))
}

// normalizeFields makes empty slices equal so that DeepEqual compares JSON values.
func normalizeFields(f Fields) Fields {
	if f.Money != nil && len(f.Money.SplitLegs) == 0 {
		m := *f.Money
		m.SplitLegs = nil
		f.Money = &m
	}
	if f.Tags != nil && len(f.Tags.TagIDs) == 0 {
		f.Tags = &TagsGroup{}
	}

	return f
}

// MarshalUpdate writes the proposal as compact JSON with members in ASCII order. It does not
// validate: DecodeProposal does.
func MarshalUpdate(u Update) []byte {
	return new(specenc.ObjectBuilder).
		Raw("base", fieldsJSON(u.Base)).
		Int("base_semantic_revision", u.BaseSemanticRevision).
		Raw("changes", fieldsJSON(u.Changes)).
		Raw("kind", quoted(KindUpdate)).
		Raw("transaction_id", quoted(u.TransactionID)).
		Int("v", Version).Bytes()
}

// MarshalDelete writes a transaction.delete proposal.
func MarshalDelete(d Delete) []byte {
	return new(specenc.ObjectBuilder).
		Int("base_semantic_revision", d.BaseSemanticRevision).
		Raw("kind", quoted(KindDelete)).
		Raw("transaction_id", quoted(d.TransactionID)).
		Int("v", Version).Bytes()
}

// MarshalReview writes a transaction.review proposal.
func MarshalReview(r Review) []byte {
	return new(specenc.ObjectBuilder).
		Raw("dismiss", stringArray(r.Dismiss)).
		Raw("kind", quoted(KindReview)).
		Raw("transaction_id", quoted(r.TransactionID)).
		Int("v", Version).Bytes()
}

func stringArray(list []string) []byte {
	out := []byte{'['}
	for i, s := range list {
		if i > 0 {
			out = append(out, ',')
		}
		out = append(out, quoted(s)...)
	}

	return append(out, ']')
}

func integerText(n int64) []byte { return []byte(strconv.FormatInt(n, 10)) }

func nullableInt(n *int64) []byte {
	if n == nil {
		return []byte("null")
	}

	return integerText(*n)
}

func nullableString(s *string) []byte {
	if s == nil {
		return []byte("null")
	}

	return quoted(*s)
}

func legArray(legs []Leg) []byte {
	out := []byte{'['}
	for i, leg := range legs {
		if i > 0 {
			out = append(out, ',')
		}
		b := new(specenc.ObjectBuilder).Int("amount_minor", leg.AmountMinor).Raw("category_id", quoted(leg.CategoryID))
		out = append(out, b.Raw("note", nullableString(leg.Note)).Bytes()...)
	}

	return append(out, ']')
}

// fieldsJSON writes the members of the groups that are present, in ASCII order.
func fieldsJSON(f Fields) []byte {
	members := map[string][]byte{}
	if f.Date != nil {
		members["transaction_date"] = quoted(*f.Date)
	}
	if f.Account != nil {
		members["account_id"], members["currency"] = quoted(f.Account.AccountID), quoted(f.Account.Currency)
	}
	if m := f.Money; m != nil {
		members["type"], members["amount_minor"] = quoted(m.Type), integerText(m.AmountMinor)
		members["category_id"], members["split_legs"] = nullableString(m.CategoryID), legArray(m.SplitLegs)
		members["payee_id"], members["payee_name"] = nullableString(m.PayeeID), nullableString(m.PayeeName)
		members["to_account_id"], members["to_amount_minor"] = nullableString(m.ToAccountID), nullableInt(m.ToAmountMinor)
		members["to_currency"] = nullableString(m.ToCurrency)
	}
	if f.Note != nil {
		members["note"] = nullableString(f.Note.Note)
	}
	if f.Tags != nil {
		members["tag_ids"] = stringArray(f.Tags.TagIDs)
	}
	names := make([]string, 0, len(members))
	for name := range members {
		names = append(names, name)
	}
	sort.Strings(names)
	b := new(specenc.ObjectBuilder)
	for _, name := range names {
		b.Raw(name, members[name])
	}

	return b.Bytes()
}
