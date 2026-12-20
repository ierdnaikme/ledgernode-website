// SQL ported verbatim from ledgernode (Sources/LedgerNodeCore/Reports/LedgerReportingQueries.swift).
// Do not edit the SQL: the Swift source is the authority. Every constant takes three positional
// arguments: currency, startDate, endDateExclusive.

export const effectiveReportingDateSql =
  "COALESCE(transaction_reporting_dates.reporting_date, transactions.transaction_date)";

/** Swift: LedgerReportingQueries.swift, `LedgerReportingQueries.categoryActivity(startDate:endDateExclusive:currency:in:)`. Verbatim. */
export const categoryActivitySql = `
SELECT
    categories.id,
    categories.name,
    categories.system_role,
    categories.is_archived,
    categories.icon_name,
    categories.tint_name,
    ledger_accounts.currency,
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS net_spending_minor,
    COUNT(DISTINCT transactions.id) AS transaction_count
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN categories
    ON categories.id = ledger_accounts.category_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
LEFT JOIN transaction_reporting_dates
    ON transaction_reporting_dates.transaction_id = transactions.id
WHERE ledger_accounts.kind = 'expense_category'
    AND ledger_accounts.currency = ?
    AND transactions.type IN ('expense', 'refund')
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?
GROUP BY
    categories.id,
    categories.name,
    categories.system_role,
    categories.is_archived,
    categories.icon_name,
    categories.tint_name,
    ledger_accounts.currency
ORDER BY net_spending_minor DESC, categories.name COLLATE NOCASE, categories.id`;

/** Swift: LedgerReportingQueries.swift, `LedgerReportingQueries.monthlyNetSpending(startDate:endDateExclusive:currency:in:)`. Verbatim. */
export const monthlyNetSpendingSql = `
SELECT
    substr(${effectiveReportingDateSql}, 1, 7) AS month,
    COALESCE(
        SUM(CASE ledger_entries.side
            WHEN 'debit' THEN ledger_entries.amount_minor
            ELSE -ledger_entries.amount_minor
        END),
        0
    ) AS net_spending_minor
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
LEFT JOIN transaction_reporting_dates
    ON transaction_reporting_dates.transaction_id = transactions.id
WHERE ledger_accounts.kind = 'expense_category'
    AND ledger_accounts.currency = ?
    AND transactions.type IN ('expense', 'refund')
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?
GROUP BY substr(${effectiveReportingDateSql}, 1, 7)
ORDER BY month ASC`;

/** Swift: LedgerReportingQueries.swift, `LedgerReportingQueries.spendingTotal(startDate:endDateExclusive:currency:in:)`. Verbatim. */
export const spendingTotalSql = `
SELECT
    COALESCE(
        SUM(CASE ledger_entries.side
            WHEN 'debit' THEN ledger_entries.amount_minor
            ELSE -ledger_entries.amount_minor
        END),
        0
    ) AS spending_minor
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
LEFT JOIN transaction_reporting_dates
    ON transaction_reporting_dates.transaction_id = transactions.id
WHERE ledger_accounts.kind = 'expense_category'
    AND ledger_accounts.currency = ?
    AND transactions.type IN ('expense', 'refund')
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?`;

/** Swift: LedgerReportingQueries.swift, `LedgerReportingQueries.incomeTotal(startDate:endDateExclusive:currency:in:)`. Verbatim. */
export const incomeTotalSql = `
SELECT
    COALESCE(
        SUM(CASE ledger_entries.side
            WHEN 'credit' THEN ledger_entries.amount_minor
            ELSE -ledger_entries.amount_minor
        END),
        0
    ) AS income_minor
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
LEFT JOIN transaction_reporting_dates
    ON transaction_reporting_dates.transaction_id = transactions.id
WHERE ledger_accounts.kind = 'income_category'
    AND ledger_accounts.currency = ?
    AND transactions.type = 'income'
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?`;
