// SQL ported verbatim from ledgernode (Sources/LedgerNodeCore/Reports/ReportsTrendReadQueries.swift).
// Do not edit the SQL: the Swift source is the authority.

const effectiveReportingDateSql =
  "COALESCE(transaction_reporting_dates.reporting_date, transactions.transaction_date)";

/** Swift: ReportsTrendReadQueries.swift, `LedgerReportingQueries.reportsTrendCategoryMetadata(currency:throughDate:in:)`. Verbatim. Positional arguments: currency, throughDate. */
export const trendCategoryMetadataSql = `
SELECT
    categories.id,
    categories.name,
    categories.kind,
    categories.system_role,
    categories.is_archived,
    categories.icon_name,
    categories.tint_name
FROM categories
WHERE categories.is_archived = 0
    OR EXISTS (
        SELECT 1
        FROM ledger_entries
        JOIN ledger_accounts
            ON ledger_accounts.id = ledger_entries.ledger_account_id
        JOIN transactions
            ON transactions.id = ledger_entries.transaction_id
        LEFT JOIN transaction_reporting_dates
            ON transaction_reporting_dates.transaction_id = transactions.id
        WHERE ledger_accounts.category_id = categories.id
            AND ledger_accounts.currency = ?
            AND ${effectiveReportingDateSql} <= ?
            AND (
                (
                    ledger_accounts.kind = 'expense_category'
                    AND transactions.type IN ('expense', 'refund')
                )
                OR (
                    ledger_accounts.kind = 'income_category'
                    AND transactions.type = 'income'
                )
            )
    )
ORDER BY categories.id`;

/** Swift: ReportsTrendReadQueries.swift, `LedgerReportingQueries.reportsTrendEarliestYear(currency:throughDate:in:)`. Verbatim. Positional arguments: currency, throughDate. */
export const trendEarliestYearSql = `
SELECT MIN(substr(${effectiveReportingDateSql}, 1, 4))
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
LEFT JOIN transaction_reporting_dates
    ON transaction_reporting_dates.transaction_id = transactions.id
WHERE ledger_accounts.currency = ?
    AND ${effectiveReportingDateSql} <= ?
    AND (
        (
            ledger_accounts.kind = 'expense_category'
            AND transactions.type IN ('expense', 'refund')
        )
        OR (
            ledger_accounts.kind = 'income_category'
            AND transactions.type = 'income'
        )
    )`;

/** Swift: ReportsTrendReadQueries.swift, `LedgerReportingQueries.reportsTrendLedgerActivity(startDate:endDateExclusive:currency:in:)`. Verbatim. Positional arguments: currency, startDate, endDateExclusive. */
export const trendLedgerActivitySql = `
SELECT
    ledger_accounts.category_id AS category_id,
    ledger_accounts.kind AS ledger_account_kind,
    substr(${effectiveReportingDateSql}, 1, 7) AS month,
    ledger_entries.side AS side,
    ledger_entries.amount_minor AS amount_minor
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
LEFT JOIN transaction_reporting_dates
    ON transaction_reporting_dates.transaction_id = transactions.id
WHERE ledger_accounts.currency = ?
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?
    AND (
        (
            ledger_accounts.kind = 'expense_category'
            AND transactions.type IN ('expense', 'refund')
        )
        OR (
            ledger_accounts.kind = 'income_category'
            AND transactions.type = 'income'
        )
    )
ORDER BY month, category_id, ledger_entries.id`;
