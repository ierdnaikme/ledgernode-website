// The report registry: every report is a SQL constant, the positional binding of its parameters
// and the row mapping. M15-M17 add ported Swift SQL, one file per Swift source, and list it here.
import { columnIndexes, type Int, intColumn, optionalText, textColumn } from "./columns";
import { accountBalances, accountMonthlyStats } from "./balanceReports";
import { netWorthHistory } from "./netWorthReport";
import {
  firstSpendingRecordDate,
  payeeActivity,
  payeeMonthlyActivity,
  withoutPayeeNetSpending,
  yearOverYearCategoryActivity,
} from "./payeeReports";
import { payeeHistory, payeeSpending } from "./payeeSpending";
import { payeeTransactions } from "./payeeTransactions";
import { yearOverYear } from "./yearOverYear";
import { trendCategoryMetadata, trendEarliestYear, trendLedgerActivity } from "./trendReports";
import { categoryActivity, incomeTotal, monthlyNetSpending, spendingTotal } from "./reportingReports";
import { type ComputedReportSpec, defineReport, type NoParams, type ReportSpec } from "./spec";
import { ReportParamError } from "./errors";
import { assertCurrencyCode, assertDateRange } from "./validate";

export interface LedgerIntegrityRow {
  readonly currency: string;
  /** Sum of all debit entries in minor units. */
  readonly debit: Int;
  /** Sum of all credit entries in minor units. Equal to `debit` in a sound ledger. */
  readonly credit: Int;
}

/**
 * ln-web's own report, NOT ported from Swift: per-currency debit and credit totals over all ledger
 * entries. Double entry means the two are equal; later it serves as a self-check.
 */
const ledgerIntegrity = defineReport<NoParams, readonly LedgerIntegrityRow[]>({
  sql: `
SELECT la.currency AS currency,
       SUM(CASE WHEN e.side = 'debit' THEN e.amount_minor ELSE 0 END) AS debit,
       SUM(CASE WHEN e.side = 'credit' THEN e.amount_minor ELSE 0 END) AS credit
FROM ledger_entries e
JOIN ledger_accounts la ON la.id = e.ledger_account_id
GROUP BY la.currency
ORDER BY la.currency`,
  bind: () => [],
  map: (rows, columns) => {
    const at = columnIndexes(columns, ["currency", "debit", "credit"]);

    return rows.map((row) => ({
      currency: textColumn(row, at.currency, "currency"),
      debit: intColumn(row, at.debit, "debit"),
      credit: intColumn(row, at.credit, "credit"),
    }));
  },
  sampleParams: {},
});

/**
 * ln-web's own report, NOT ported from Swift: the distinct currencies of `user_accounts`, sorted.
 * It feeds the currency switcher.
 */
const currencies = defineReport<NoParams, readonly string[]>({
  sql: "SELECT DISTINCT currency FROM user_accounts ORDER BY currency",
  bind: () => [],
  map: (rows, columns) => {
    const at = columnIndexes(columns, ["currency"]);

    return rows.map((row) => textColumn(row, at.currency, "currency"));
  },
  sampleParams: {},
});

export interface TransactionDateBounds {
  /** The earliest `transaction_date` (`YYYY-MM-DD`). */
  readonly first: string;
  /** The latest `transaction_date`. */
  readonly last: string;
}

/**
 * ln-web's own report, NOT ported from Swift: the earliest and latest `transaction_date` among
 * transactions that post to a non-archived user account in the currency (the same join and filter
 * as the net worth history with `includeArchived: false`). `null` when there are none.
 */
const transactionDateBounds = defineReport<{ readonly currency: string }, TransactionDateBounds | null>({
  sql: `
SELECT MIN(t.transaction_date) AS first_date, MAX(t.transaction_date) AS last_date
FROM transactions t
WHERE EXISTS (
    SELECT 1
    FROM ledger_entries e
    JOIN ledger_accounts la ON la.id = e.ledger_account_id
    JOIN user_accounts ua ON ua.id = la.user_account_id
    WHERE e.transaction_id = t.id
        AND la.kind = 'user_account'
        AND ua.currency = ?
        AND ua.is_archived = 0
)`,
  bind: (params) => {
    assertCurrencyCode(params.currency);

    return [params.currency];
  },
  map: (rows, columns) => {
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    const at = columnIndexes(columns, ["first_date", "last_date"]);
    const first = optionalText(row, at.first_date, "first_date");
    const last = optionalText(row, at.last_date, "last_date");

    return first === null || last === null ? null : { first, last };
  },
  sampleParams: { currency: "EUR" },
});

/**
 * ln-web's own report, NOT ported from Swift: the distinct `YYYY-MM` months that have a
 * transaction on a non-archived user account in the currency (the filter of `transactionDateBounds`),
 * newest first. It feeds the period picker.
 */
const transactionMonths = defineReport<{ readonly currency: string }, readonly string[]>({
  sql: `
SELECT DISTINCT substr(COALESCE(trd.reporting_date, t.transaction_date), 1, 7) AS month
FROM transactions t
LEFT JOIN transaction_reporting_dates trd ON trd.transaction_id = t.id
WHERE EXISTS (
    SELECT 1
    FROM ledger_entries e
    JOIN ledger_accounts la ON la.id = e.ledger_account_id
    JOIN user_accounts ua ON ua.id = la.user_account_id
    WHERE e.transaction_id = t.id
        AND la.kind = 'user_account'
        AND ua.currency = ?
        AND ua.is_archived = 0
)
ORDER BY month DESC`,
  bind: (params) => {
    assertCurrencyCode(params.currency);

    return [params.currency];
  },
  map: (rows, columns) => {
    const at = columnIndexes(columns, ["month"]);

    return rows.map((row) => textColumn(row, at.month, "month"));
  },
  sampleParams: { currency: "EUR" },
});

export interface CategoryTransaction {
  readonly transactionID: string;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  /** `null` when the transaction has no payee. */
  readonly payeeName: string | null;
  /** This category's share: debit minus credit on its expense account, so a refund is negative. */
  readonly amountMinor: Int;
  /** The split leg's note if it has one, else the transaction's. */
  readonly note: string | null;
}

/**
 * ln-web's own report, NOT ported from Swift: the expense and refund transactions of one expense
 * category in a window, one row per transaction. The amount is debit minus credit on the
 * category's ledger account, which gives a split leg's share and a negative refund, so the rows
 * sum to that category's `categoryActivity.netSpendingMinor`. Ordered by date, then id.
 */
const categoryTransactions = defineReport<
  { readonly categoryID: string; readonly currency: string; readonly startDate: string; readonly endDateExclusive: string },
  readonly CategoryTransaction[]
>({
  sql: `
SELECT
    t.id AS transaction_id,
    t.transaction_date AS transaction_date,
    p.name AS payee_name,
    SUM(CASE e.side WHEN 'debit' THEN e.amount_minor ELSE -e.amount_minor END) AS amount_minor,
    COALESCE(NULLIF(l.note, ''), NULLIF(t.note, '')) AS note
FROM ledger_entries e
JOIN ledger_accounts la ON la.id = e.ledger_account_id
JOIN transactions t ON t.id = e.transaction_id
LEFT JOIN transaction_reporting_dates trd ON trd.transaction_id = t.id
LEFT JOIN payees p ON p.id = t.payee_id
LEFT JOIN transaction_split_legs l ON l.transaction_id = t.id AND l.category_id = la.category_id
WHERE la.kind = 'expense_category'
    AND la.category_id = ?
    AND la.currency = ?
    AND t.type IN ('expense', 'refund')
    AND COALESCE(trd.reporting_date, t.transaction_date) >= ?
    AND COALESCE(trd.reporting_date, t.transaction_date) < ?
GROUP BY t.id, t.transaction_date, p.name, l.note, t.note
ORDER BY t.transaction_date, t.id`,
  bind: (params) => {
    assertCurrencyCode(params.currency);
    assertDateRange(params.startDate, params.endDateExclusive);

    return [params.categoryID, params.currency, params.startDate, params.endDateExclusive];
  },
  map: (rows, columns) => {
    const at = columnIndexes(columns, ["transaction_id", "transaction_date", "payee_name", "amount_minor", "note"]);

    return rows.map((row) => ({
      transactionID: textColumn(row, at.transaction_id, "transaction_id"),
      date: textColumn(row, at.transaction_date, "transaction_date"),
      payeeName: optionalText(row, at.payee_name, "payee_name"),
      amountMinor: intColumn(row, at.amount_minor, "amount_minor"),
      note: optionalText(row, at.note, "note"),
    }));
  },
  sampleParams: { categoryID: "none", currency: "EUR", startDate: "2025-12-01", endDateExclusive: "2026-01-01" },
});

export interface TopProduct {
  readonly normalizedKey: string;
  /** The product memory's display text when one exists for the key, else the most recent line's description. */
  readonly label: string;
  readonly totalNetMinor: Int;
  readonly lineCount: Int;
  /** `YYYY-MM-DD` of the latest line in the window. */
  readonly lastSeen: string;
}

/**
 * ln-web's own report, NOT ported from Swift; the D8 prototype (Products view). Receipt lines of
 * receipts in one currency whose date falls in the window, grouped by `normalized_key`. A line's
 * date is the receipt's date, or its transaction's date when the receipt has none. The label is the
 * product memory's display text, else the description of the most recent line (by date, then id) in
 * the window. Ordered by total net descending, then label, then key. Bind order: currency,
 * start date, end date (exclusive), limit.
 */
const topProducts = defineReport<
  { readonly currency: string; readonly startDate: string; readonly endDateExclusive: string; readonly limit: number },
  readonly TopProduct[]
>({
  sql: `
WITH dated AS (
    SELECT l.id AS line_id,
           l.normalized_key AS normalized_key,
           l.description AS description,
           l.net_minor AS net_minor,
           COALESCE(r.receipt_date, t.transaction_date) AS line_date
    FROM receipt_lines l
    JOIN receipts r ON r.id = l.receipt_id
    JOIN transactions t ON t.id = r.transaction_id
    WHERE r.currency = ?
), lines AS (
    SELECT * FROM dated WHERE line_date >= ? AND line_date < ?
)
SELECT g.normalized_key AS normalized_key,
       COALESCE(
           (SELECT m.display_text FROM receipt_product_memories m WHERE m.normalized_key = g.normalized_key),
           (SELECT x.description FROM lines x WHERE x.normalized_key = g.normalized_key
            ORDER BY x.line_date DESC, x.line_id DESC LIMIT 1)
       ) AS label,
       SUM(g.net_minor) AS total_net_minor,
       COUNT(*) AS line_count,
       MAX(g.line_date) AS last_seen
FROM lines g
GROUP BY g.normalized_key
ORDER BY total_net_minor DESC, label, g.normalized_key
LIMIT ?`,
  bind: (params) => {
    assertCurrencyCode(params.currency);
    assertDateRange(params.startDate, params.endDateExclusive);
    if (!Number.isInteger(params.limit) || params.limit < 1) {
      throw new ReportParamError("invalidLimit", `invalid limit: ${String(params.limit)}`);
    }

    return [params.currency, params.startDate, params.endDateExclusive, params.limit];
  },
  map: (rows, columns) => {
    const at = columnIndexes(columns, ["normalized_key", "label", "total_net_minor", "line_count", "last_seen"]);

    return rows.map((row) => ({
      normalizedKey: textColumn(row, at.normalized_key, "normalized_key"),
      label: textColumn(row, at.label, "label"),
      totalNetMinor: intColumn(row, at.total_net_minor, "total_net_minor"),
      lineCount: intColumn(row, at.line_count, "line_count"),
      lastSeen: textColumn(row, at.last_seen, "last_seen"),
    }));
  },
  sampleParams: { currency: "EUR", startDate: "2026-09-01", endDateExclusive: "2026-10-01", limit: 15 },
});

export interface ProductPricePoint {
  readonly lineID: string;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  readonly netMinor: Int;
  readonly grossMinor: Int;
  readonly discountMinor: Int;
}

/**
 * ln-web's own report, NOT ported from Swift; the D8 prototype (Products view). Every receipt line
 * of one product (`normalized_key`) on receipts in the currency, over all time, one row per line,
 * ordered by date (receipt date, else transaction date), then line id. Bind order: currency,
 * normalized key.
 */
const productPriceHistory = defineReport<{ readonly currency: string; readonly normalizedKey: string }, readonly ProductPricePoint[]>({
  sql: `
SELECT l.id AS line_id,
       COALESCE(r.receipt_date, t.transaction_date) AS line_date,
       l.net_minor AS net_minor,
       l.gross_minor AS gross_minor,
       l.discount_minor AS discount_minor
FROM receipt_lines l
JOIN receipts r ON r.id = l.receipt_id
JOIN transactions t ON t.id = r.transaction_id
WHERE r.currency = ?
    AND l.normalized_key = ?
ORDER BY line_date, l.id`,
  bind: (params) => {
    assertCurrencyCode(params.currency);

    return [params.currency, params.normalizedKey];
  },
  map: (rows, columns) => {
    const at = columnIndexes(columns, ["line_id", "line_date", "net_minor", "gross_minor", "discount_minor"]);

    return rows.map((row) => ({
      lineID: textColumn(row, at.line_id, "line_id"),
      date: textColumn(row, at.line_date, "line_date"),
      netMinor: intColumn(row, at.net_minor, "net_minor"),
      grossMinor: intColumn(row, at.gross_minor, "gross_minor"),
      discountMinor: intColumn(row, at.discount_minor, "discount_minor"),
    }));
  },
  sampleParams: { currency: "EUR", normalizedKey: "bio milk 1l" },
});

export const registry = {
  ledgerIntegrity,
  currencies,
  transactionDateBounds,
  transactionMonths,
  categoryTransactions,
  topProducts,
  productPriceHistory,
  accountBalances,
  accountMonthlyStats,
  netWorthHistory,
  categoryActivity,
  monthlyNetSpending,
  spendingTotal,
  incomeTotal,
  trendCategoryMetadata,
  trendEarliestYear,
  trendLedgerActivity,
  payeeActivity,
  withoutPayeeNetSpending,
  payeeMonthlyActivity,
  firstSpendingRecordDate,
  yearOverYearCategoryActivity,
  payeeTransactions,
  payeeSpending,
  payeeHistory,
  yearOverYear,
} as const;

export type Registry = typeof registry;
export type ReportName = keyof Registry;
/** Parameters come from `sampleParams`, which both entry forms carry with the type `P`. */
export type ReportParams<N extends ReportName> = Registry[N] extends { readonly sampleParams: infer P } ? P : never;
export type ReportResult<N extends ReportName> =
  Registry[N] extends ReportSpec<infer _P, infer R>
    ? R
    : Registry[N] extends ComputedReportSpec<infer _P, infer R>
      ? R
      : never;
