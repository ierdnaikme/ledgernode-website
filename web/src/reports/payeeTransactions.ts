// ln-web's own report, NOT ported from Swift: expense and refund transactions of one payee in a
// reporting-date window, one row per transaction. A split counts at its full amount with
// `isSplit: true` and `categoryName: null`; a refund is negative. Ordered by transaction_date,
// then id, as `categoryTransactions`.
import { boolFromInt, columnIndexes, type Int, intColumn, optionalText, textColumn } from "./columns";
import { defineReport } from "./spec";
import { assertCurrencyCode, assertDateRange } from "./validate";

export interface PayeeTransactionsParams {
  readonly payeeID: string;
  readonly currency: string;
  readonly startDate: string;
  readonly endDateExclusive: string;
}

export interface PayeeTransaction {
  readonly transactionID: string;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  /** `YYYY-MM-DD` override from `transaction_reporting_dates`, or null when none. */
  readonly reportingDate: string | null;
  /** `'expense'` or `'refund'`. */
  readonly type: string;
  /** Debit minus credit over the transaction's `expense_category` entries in the currency. */
  readonly amountMinor: Int;
  /** The one expense category's name, or null when `isSplit` is true. */
  readonly categoryName: string | null;
  readonly isSplit: boolean;
  /** The transaction's note, or null when empty. */
  readonly note: string | null;
}

export const payeeTransactions = defineReport<PayeeTransactionsParams, readonly PayeeTransaction[]>({
  sql: `
SELECT
    t.id AS transaction_id,
    t.transaction_date AS transaction_date,
    trd.reporting_date AS reporting_date,
    t.type AS type,
    SUM(CASE e.side WHEN 'debit' THEN e.amount_minor ELSE -e.amount_minor END) AS amount_minor,
    CASE WHEN EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)
        THEN NULL
        ELSE c.name
    END AS category_name,
    EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id) AS is_split,
    NULLIF(t.note, '') AS note
FROM ledger_entries e
JOIN ledger_accounts la ON la.id = e.ledger_account_id
JOIN transactions t ON t.id = e.transaction_id
LEFT JOIN transaction_reporting_dates trd ON trd.transaction_id = t.id
LEFT JOIN categories c ON c.id = t.category_id
WHERE la.kind = 'expense_category'
    AND la.currency = ?
    AND t.type IN ('expense', 'refund')
    AND t.payee_id = ?
    AND COALESCE(trd.reporting_date, t.transaction_date) >= ?
    AND COALESCE(trd.reporting_date, t.transaction_date) < ?
GROUP BY t.id, t.transaction_date, trd.reporting_date, t.type, c.name, t.note
ORDER BY t.transaction_date, t.id`,
  bind: (params) => {
    assertCurrencyCode(params.currency);
    assertDateRange(params.startDate, params.endDateExclusive);

    return [params.currency, params.payeeID, params.startDate, params.endDateExclusive];
  },
  map: (rows, columns) => {
    const at = columnIndexes(columns, [
      "transaction_id",
      "transaction_date",
      "reporting_date",
      "type",
      "amount_minor",
      "category_name",
      "is_split",
      "note",
    ]);

    return rows.map((row) => ({
      transactionID: textColumn(row, at.transaction_id, "transaction_id"),
      date: textColumn(row, at.transaction_date, "transaction_date"),
      reportingDate: optionalText(row, at.reporting_date, "reporting_date"),
      type: textColumn(row, at.type, "type"),
      amountMinor: intColumn(row, at.amount_minor, "amount_minor"),
      categoryName: optionalText(row, at.category_name, "category_name"),
      isSplit: boolFromInt(row, at.is_split, "is_split"),
      note: optionalText(row, at.note, "note"),
    }));
  },
  sampleParams: {
    payeeID: "1B676976-85C5-4E10-AD95-8673FF4B024F",
    currency: "EUR",
    startDate: "2026-09-01",
    endDateExclusive: "2026-10-01",
  },
});
