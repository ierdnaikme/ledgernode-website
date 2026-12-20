// SQL ported from ledgernode:
// - Sources/LedgerNodeCore/Reports/LedgerReportingQueries+Payees.swift
// - Sources/LedgerNodeCore/Reports/LedgerReportingQueries+FirstRecord.swift
// - Sources/LedgerNodeCore/Reports/LedgerReportingQueries+YearOverYear.swift
// Do not edit the SQL: the Swift sources are the authority.
import { effectiveReportingDateSql } from "./reportingQueries";

/** Swift: LedgerReportingQueries+Payees.swift, `LedgerReportingQueries.payeeActivity(startDate:endDateExclusive:currency:in:)`. Verbatim except the reporting-date join (YD1). Positional arguments: currency, startDate, endDateExclusive. */
export const payeeActivitySql = `
SELECT
    payees.id,
    payees.name,
    payees.deleted_at IS NOT NULL AS is_deleted,
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS net_spending_minor,
    COUNT(DISTINCT transactions.id) AS transaction_count
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
LEFT JOIN transaction_reporting_dates
    ON transaction_reporting_dates.transaction_id = transactions.id
JOIN payees
    ON payees.id = transactions.payee_id
WHERE ledger_accounts.kind = 'expense_category'
    AND ledger_accounts.currency = ?
    AND transactions.type IN ('expense', 'refund')
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?
GROUP BY payees.id, payees.name, payees.deleted_at
ORDER BY net_spending_minor DESC, payees.name COLLATE NOCASE, payees.id`;

/** Swift: LedgerReportingQueries+Payees.swift, `LedgerReportingQueries.withoutPayeeNetSpending(startDate:endDateExclusive:currency:in:)`. Verbatim except the reporting-date join (YD1). Positional arguments: currency, startDate, endDateExclusive. */
export const withoutPayeeNetSpendingSql = `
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
    AND transactions.payee_id IS NULL
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?`;

/** Swift: LedgerReportingQueries+Payees.swift, `LedgerReportingQueries.payeeMonthlyActivity(payeeID:startDate:endDateExclusive:currency:in:)`. Verbatim except the reporting-date join (YD1). Positional arguments: currency, payeeID, startDate, endDateExclusive. */
export const payeeMonthlyActivitySql = `
SELECT
    substr(${effectiveReportingDateSql}, 1, 7) AS month,
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS net_spending_minor,
    COUNT(DISTINCT transactions.id) AS transaction_count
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
    AND transactions.payee_id = ?
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?
GROUP BY substr(${effectiveReportingDateSql}, 1, 7)
ORDER BY month ASC`;

/** Swift: LedgerReportingQueries+FirstRecord.swift, `LedgerReportingQueries.firstSpendingRecordDate(currency:in:)`. Verbatim except the reporting-date join (YD1). Positional arguments: currency. */
export const firstSpendingRecordDateSql = `
SELECT MIN(${effectiveReportingDateSql})
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
LEFT JOIN transaction_reporting_dates
    ON transaction_reporting_dates.transaction_id = transactions.id
WHERE ledger_accounts.kind = 'expense_category'
    AND ledger_accounts.currency = ?
    AND transactions.type IN ('expense', 'refund')`;

const signedAmountSql = `CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END`;
const inRangeSql = `(${effectiveReportingDateSql} >= ? AND ${effectiveReportingDateSql} < ?)`;

/** Swift: LedgerReportingQueries+YearOverYear.swift, `LedgerReportingQueries.yearOverYearCategoryActivity(thisStartDate:thisEndDateExclusive:lastStartDate:lastEndDateExclusive:currency:in:)`. Verbatim except the reporting-date join (YD1). Positional arguments: thisStartDate, thisEndDateExclusive, lastStartDate, lastEndDateExclusive, currency, thisStartDate, thisEndDateExclusive, lastStartDate, lastEndDateExclusive. */
export const yearOverYearCategoryActivitySql = `
SELECT
    categories.id,
    categories.name,
    categories.system_role,
    categories.is_archived,
    categories.icon_name,
    categories.tint_name,
    COALESCE(SUM(CASE WHEN ${inRangeSql} THEN ${signedAmountSql} END), 0)
        AS this_period_minor,
    COALESCE(SUM(CASE WHEN ${inRangeSql} THEN ${signedAmountSql} END), 0)
        AS last_period_minor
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
    AND (${inRangeSql} OR ${inRangeSql})
GROUP BY
    categories.id,
    categories.name,
    categories.system_role,
    categories.is_archived,
    categories.icon_name,
    categories.tint_name
ORDER BY categories.id`;
