package ledgerfixture

// Flag is an SQLite boolean column: INTEGER 0 or 1. It encodes as the number, not as true or
// false, so a row marshals to the same JSON the mirror carries (spec: booleans are 0 or 1).
type Flag bool

// MarshalJSON writes 1 or 0.
func (f Flag) MarshalJSON() ([]byte, error) {
	if f {
		return []byte("1"), nil
	}

	return []byte("0"), nil
}

// UnmarshalJSON accepts 1 or 0 only.
func (f *Flag) UnmarshalJSON(data []byte) error {
	switch string(data) {
	case "1":
		*f = true
	case "0":
		*f = false
	default:
		return &flagError{text: string(data)}
	}

	return nil
}

type flagError struct{ text string }

func (e *flagError) Error() string { return "ledgerfixture: flag must be 0 or 1, got " + e.text }

// The row types below mirror the final shape of the core tables in the Swift database schema
// (the authority). There is one struct per table and one field per column, in DDL order.
//
//   - The json tag is the SQLite column name. No tag has omitempty, so marshalling a row gives
//     every column, which is the shape of a mirror row.
//   - A nullable column is a pointer: nil is NULL, never a zero value.
//   - TEXT is string, INTEGER is int64, and boolean INTEGER columns are Flag.
//
// transactions.source_text is not a field: the mirror leaves it out (Phase 1 plan, P5), and the
// fixture never sets it.

// UserAccount is a row of user_accounts.
type UserAccount struct {
	ID                  string `json:"id"`
	Name                string `json:"name"`
	NormalizedName      string `json:"normalized_name"`
	Type                string `json:"type"`
	Currency            string `json:"currency"`
	OpeningBalanceMinor int64  `json:"opening_balance_minor"`
	OpenedOn            string `json:"opened_on"`
	BalanceStartDate    string `json:"balance_start_date"`
	IsDefault           Flag   `json:"is_default"`
	CreditBalanceStyle  string `json:"credit_balance_style"`
	IsArchived          Flag   `json:"is_archived"`
	CreatedAt           string `json:"created_at"`
	UpdatedAt           string `json:"updated_at"`
}

// Category is a row of categories.
type Category struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	NormalizedName string  `json:"normalized_name"`
	Kind           string  `json:"kind"`
	Description    *string `json:"description"`
	SystemRole     *string `json:"system_role"`
	IconName       *string `json:"icon_name"`
	TintName       *string `json:"tint_name"`
	IsArchived     Flag    `json:"is_archived"`
	CreatedAt      string  `json:"created_at"`
	UpdatedAt      string  `json:"updated_at"`
}

// Payee is a row of payees.
type Payee struct {
	ID                string  `json:"id"`
	Name              string  `json:"name"`
	NormalizedName    string  `json:"normalized_name"`
	DeletedAt         *string `json:"deleted_at"`
	MergedIntoPayeeID *string `json:"merged_into_payee_id"`
	CreatedAt         string  `json:"created_at"`
	UpdatedAt         string  `json:"updated_at"`
}

// Transaction is a row of transactions, without source_text.
type Transaction struct {
	ID                  string  `json:"id"`
	Type                string  `json:"type"`
	TransactionDate     string  `json:"transaction_date"`
	AmountMinor         int64   `json:"amount_minor"`
	Currency            string  `json:"currency"`
	AccountID           string  `json:"account_id"`
	ToAccountID         *string `json:"to_account_id"`
	ToAmountMinor       *int64  `json:"to_amount_minor"`
	ToCurrency          *string `json:"to_currency"`
	CategoryID          *string `json:"category_id"`
	PayeeID             *string `json:"payee_id"`
	Note                *string `json:"note"`
	TargetBalanceMinor  *int64  `json:"target_balance_minor"`
	LinkedTransactionID *string `json:"linked_transaction_id"`
	Source              string  `json:"source"`
	CreatedAt           string  `json:"created_at"`
	UpdatedAt           string  `json:"updated_at"`
	SemanticRevision    int64   `json:"semantic_revision"`
}

// TransactionSplitLeg is a row of transaction_split_legs.
type TransactionSplitLeg struct {
	ID            string  `json:"id"`
	TransactionID string  `json:"transaction_id"`
	CategoryID    string  `json:"category_id"`
	AmountMinor   int64   `json:"amount_minor"`
	Note          *string `json:"note"`
	LineOrder     int64   `json:"line_order"`
	CreatedAt     string  `json:"created_at"`
}

// LedgerAccount is a row of ledger_accounts.
type LedgerAccount struct {
	ID            string  `json:"id"`
	Kind          string  `json:"kind"`
	Currency      string  `json:"currency"`
	UserAccountID *string `json:"user_account_id"`
	CategoryID    *string `json:"category_id"`
	CreatedAt     string  `json:"created_at"`
}

// LedgerEntry is a row of ledger_entries.
type LedgerEntry struct {
	ID              string `json:"id"`
	TransactionID   string `json:"transaction_id"`
	LedgerAccountID string `json:"ledger_account_id"`
	Side            string `json:"side"`
	AmountMinor     int64  `json:"amount_minor"`
	LineOrder       int64  `json:"line_order"`
	CreatedAt       string `json:"created_at"`
}

// Tag is a row of tags.
type Tag struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	NormalizedName string `json:"normalized_name"`
	IsArchived     Flag   `json:"is_archived"`
	CreatedAt      string `json:"created_at"`
	UpdatedAt      string `json:"updated_at"`
}

// TransactionTag is a row of transaction_tags.
type TransactionTag struct {
	TransactionID string `json:"transaction_id"`
	TagID         string `json:"tag_id"`
	CreatedAt     string `json:"created_at"`
}

// Receipt is a row of receipts.
type Receipt struct {
	ID                     string  `json:"id"`
	TransactionID          string  `json:"transaction_id"`
	Currency               string  `json:"currency"`
	ReceiptDate            *string `json:"receipt_date"`
	LinesTotalMinor        int64   `json:"lines_total_minor"`
	PaidAnotherWayMinor    int64   `json:"paid_another_way_minor"`
	PaidAnotherWayCoverage string  `json:"paid_another_way_coverage"`
	AppliedAmountMinor     int64   `json:"applied_amount_minor"`
	ParserVersion          int64   `json:"parser_version"`
	CreatedAt              string  `json:"created_at"`
	UpdatedAt              string  `json:"updated_at"`
}

// ReceiptLine is a row of receipt_lines.
type ReceiptLine struct {
	ID            string `json:"id"`
	ReceiptID     string `json:"receipt_id"`
	LineOrder     int64  `json:"line_order"`
	Description   string `json:"description"`
	NormalizedKey string `json:"normalized_key"`
	GrossMinor    int64  `json:"gross_minor"`
	DiscountMinor int64  `json:"discount_minor"`
	NetMinor      int64  `json:"net_minor"`
	ProductType   string `json:"product_type"`
	CategoryID    string `json:"category_id"`
}

// ReceiptProductMemory is a row of receipt_product_memories.
type ReceiptProductMemory struct {
	NormalizedKey      string  `json:"normalized_key"`
	DisplayText        string  `json:"display_text"`
	ProductType        string  `json:"product_type"`
	CategoryOverrideID *string `json:"category_override_id"`
	ConfirmedCount     int64   `json:"confirmed_count"`
	UpdatedAt          string  `json:"updated_at"`
}

// TransactionReviewReason is a row of transaction_review_reasons (mirror schema 1.3). It reaches the
// 1.3 output only; mirror-1.0.json, mirror-1.1.json and mirror-1.2.json never ship it.
type TransactionReviewReason struct {
	TransactionID string `json:"transaction_id"`
	Reason        string `json:"reason"`
	Status        string `json:"status"`
	CreatedAt     string `json:"created_at"`
	UpdatedAt     string `json:"updated_at"`
}

// Ledger is the whole synthetic ledger: one slice of rows per table, in generation order (not
// sorted by primary key; a projection that needs an order sorts for itself). Build returns every
// slice non-nil, so each table encodes as [] and never null.
type Ledger struct {
	BaseCurrency           string
	UserAccounts           []UserAccount
	Categories             []Category
	Payees                 []Payee
	Transactions           []Transaction
	TransactionSplitLegs   []TransactionSplitLeg
	LedgerAccounts         []LedgerAccount
	LedgerEntries          []LedgerEntry
	Tags                   []Tag
	TransactionTags        []TransactionTag
	Receipts               []Receipt
	ReceiptLines           []ReceiptLine
	ReceiptProductMemories []ReceiptProductMemory
	// TransactionReviewReasons has active uncategorized, missing_payee and possible_duplicate rows,
	// one dismissed row and one row with a reason the app does not have (future_reason).
	TransactionReviewReasons []TransactionReviewReason
}

// TransactionReportingDate is a row of transaction_reporting_dates (mirror schema 1.4).
type TransactionReportingDate struct {
	TransactionID string `json:"transaction_id"`
	ReportingDate string `json:"reporting_date"`
}

// Product is a row of products (mirror schema 1.5), which the phone builds for the mirror.
type Product struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	CommonName *string `json:"common_name"`
}

// ProductText is a row of product_texts (mirror schema 1.5).
type ProductText struct {
	NormalizedKey string `json:"normalized_key"`
	ProductID     string `json:"product_id"`
}

// ReceiptLineQuantity is a row of receipt_line_quantities (mirror schema 1.5).
type ReceiptLineQuantity struct {
	ReceiptLineID string `json:"receipt_line_id"`
	Amount        int64  `json:"amount"`
	Unit          string `json:"unit"`
}
