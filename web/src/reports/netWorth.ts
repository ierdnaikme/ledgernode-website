// SQL ported verbatim from ledgernode (Sources/LedgerNodeCore/Transactions/NetWorthHistoryService.swift).
// Do not edit the SQL: the Swift source is the authority.

/**
 * Swift: NetWorthHistoryService.swift, `NetWorthHistoryService.history(in:currency:startDate:endDate:includeArchived:)`,
 * the starting-balance query. Verbatim. Positional arguments: currency, includeArchived (1 or 0), startDate.
 */
export const netWorthStartingBalanceSql = `
SELECT COALESCE(
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END),
    0
)
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN user_accounts
    ON user_accounts.id = ledger_accounts.user_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
WHERE ledger_accounts.kind = 'user_account'
    AND user_accounts.currency = ?
    AND (? = 1 OR user_accounts.is_archived = 0)
    AND transactions.transaction_date <= ?`;

/**
 * Swift: NetWorthHistoryService.swift, same function, the daily-changes query. Verbatim. Positional
 * arguments: currency, includeArchived (1 or 0), startDate, endDate.
 */
export const netWorthDailyChangesSql = `
SELECT
    transactions.transaction_date AS local_date,
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS change_minor
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN user_accounts
    ON user_accounts.id = ledger_accounts.user_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
WHERE ledger_accounts.kind = 'user_account'
    AND user_accounts.currency = ?
    AND (? = 1 OR user_accounts.is_archived = 0)
    AND transactions.transaction_date > ?
    AND transactions.transaction_date <= ?
GROUP BY transactions.transaction_date
HAVING SUM(CASE ledger_entries.side
    WHEN 'debit' THEN ledger_entries.amount_minor
    ELSE -ledger_entries.amount_minor
END) != 0
ORDER BY transactions.transaction_date ASC`;
