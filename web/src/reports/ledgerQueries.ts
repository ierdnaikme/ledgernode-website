// SQL ported verbatim from ledgernode (Sources/LedgerNodeCore/Transactions/LedgerQueryService.swift).
// Do not edit the SQL: the Swift source is the authority.

/**
 * Swift: LedgerQueryService.swift, `LedgerQueryService.accountBalances(includeArchived:)` (the sync
 * and async variants hold identical SQL). Verbatim. One positional argument: includeArchived as 1 or 0.
 */
export const accountBalancesSql = `
SELECT
    user_accounts.id,
    user_accounts.name,
    user_accounts.type,
    user_accounts.currency,
    COALESCE(
        SUM(CASE ledger_entries.side
            WHEN 'debit' THEN ledger_entries.amount_minor
            ELSE -ledger_entries.amount_minor
        END),
        0
    ) AS balance_minor
FROM user_accounts
LEFT JOIN ledger_accounts
    ON ledger_accounts.kind = 'user_account'
    AND ledger_accounts.user_account_id = user_accounts.id
LEFT JOIN ledger_entries
    ON ledger_entries.ledger_account_id = ledger_accounts.id
WHERE (? = 1 OR user_accounts.is_archived = 0)
GROUP BY
    user_accounts.id,
    user_accounts.name,
    user_accounts.type,
    user_accounts.currency
ORDER BY user_accounts.name COLLATE NOCASE`;

/**
 * Swift: LedgerQueryService.swift, `LedgerQueryService.accountMonthlyStats(accountID:monthStart:monthEndExclusive:)`
 * (the sync and async variants hold identical SQL). Verbatim. Positional arguments: monthStart,
 * monthEndExclusive, accountID.
 */
export const accountMonthlyStatsSql = `
SELECT
    COALESCE(
        SUM(CASE
            WHEN transactions.type = 'income'
                AND transactions.account_id = user_accounts.id
                AND transactions.currency = user_accounts.currency
            THEN transactions.amount_minor
            ELSE 0
        END),
        0
    ) AS income_minor,
    COALESCE(
        SUM(CASE
            WHEN transactions.type = 'expense'
                AND transactions.account_id = user_accounts.id
                AND transactions.currency = user_accounts.currency
            THEN transactions.amount_minor
            WHEN transactions.type = 'refund'
                AND transactions.account_id = user_accounts.id
                AND transactions.currency = user_accounts.currency
            THEN -transactions.amount_minor
            ELSE 0
        END),
        0
    ) AS spending_minor,
    COALESCE(
        SUM(CASE
            WHEN transactions.type = 'expense'
                AND transactions.account_id = user_accounts.id
                AND transactions.currency = user_accounts.currency
            THEN transactions.amount_minor
            WHEN transactions.type = 'refund'
                AND transactions.account_id = user_accounts.id
                AND transactions.currency = user_accounts.currency
            THEN -transactions.amount_minor
            ELSE 0
        END),
        0
    ) AS charge_minor,
    COALESCE(
        SUM(CASE
            WHEN transactions.type = 'transfer'
                AND transactions.to_account_id = user_accounts.id
            THEN CASE
                WHEN transactions.to_currency = user_accounts.currency
                THEN COALESCE(
                    transactions.to_amount_minor,
                    transactions.amount_minor
                )
                ELSE transactions.amount_minor
            END
            ELSE 0
        END),
        0
    ) AS payment_minor
FROM user_accounts
LEFT JOIN transactions
    ON (
        transactions.account_id = user_accounts.id
        OR transactions.to_account_id = user_accounts.id
    )
    AND transactions.transaction_date >= ?
    AND transactions.transaction_date < ?
    AND transactions.type != 'opening_balance'
WHERE user_accounts.id = ?
GROUP BY user_accounts.id`;
