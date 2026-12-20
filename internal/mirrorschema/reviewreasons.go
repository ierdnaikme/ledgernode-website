package mirrorschema

// The review-reason table of schema 1.3 (spec/mirror.md, section 10).
const (
	// TableReviewReasons is the table's name.
	TableReviewReasons = "transaction_review_reasons"
	// MaxReviewReasonLength is the longest reason the DDL accepts, in characters.
	MaxReviewReasonLength = 64

	ReviewActive    = "active"
	ReviewDismissed = "dismissed"
)

// KnownReviewReasons are the reasons the app has today. The set is open on purpose: the DDL checks
// only the length, so a reason the app adds later is valid, and a reader shows one it does not know
// as "Needs review".
var KnownReviewReasons = []string{
	"uncategorized", "suggested_new_category", "missing_payee", "low_confidence_date", "possible_duplicate",
	"possible_reconciled_transfer_collision",
}

// IsKnownReviewReason reports whether the app has the reason today.
func IsKnownReviewReason(reason string) bool {
	for _, r := range KnownReviewReasons {
		if r == reason {
			return true
		}
	}

	return false
}
