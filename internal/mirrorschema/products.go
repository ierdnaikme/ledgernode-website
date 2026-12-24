package mirrorschema

// The reporting-date table of schema 1.4 and the product tables of schema 1.5 (spec/mirror.md,
// sections 11 and 12).
const (
	TableReportingDates = "transaction_reporting_dates"
	TableProducts       = "products"
	TableProductTexts   = "product_texts"
	TableLineQuantities = "receipt_line_quantities"

	// The units of a quantity. The set is closed.
	UnitMilliliters = "ml"
	UnitGrams       = "g"
	UnitPieces      = "piece"
)
