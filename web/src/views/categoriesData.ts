// Data for the category breakdown: net spending per expense category in a period, from the ported
// `categoryActivity`, comparison baselines (same month last year, previous period, average month),
// and the colour order shared with the Spending view. Not ported from Swift.
import { queryOf } from "../entry/choices";
import type { Int } from "../reports/columns";
import { ReportOverflowError } from "../reports/errors";
import { roundedAverage } from "../reports/payeeSpending";
import type { CategoryTransaction } from "../reports/registry";
import type { CategoryActivity } from "../reports/reportingReports";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { int64Max, int64Min } from "../reports/trend";
import { assertCurrencyCode, assertDateRange } from "../reports/validate";
import { addMonths } from "./dashboardData";
import { effectiveTodayForMonth } from "./payeeDetailText";
import { shareFraction } from "./payeesData";
import type { Period } from "./period";
import { loadMonthlySpending, monthRange, nextMonthStart } from "./spendingData";

export interface CategoryBreakdown {
  /** All categories with activity in the period, largest net spending first (the report's order). */
  readonly rows: readonly CategoryActivity[];
  /** `spendingTotal` over the period. */
  readonly totalMinor: Int;
  /** Category ids in the Spending view's order, for `categoryColour`. */
  readonly colourOrder: readonly string[];
}

export const categoryCompares = ["lastYear", "previous", "average"] as const;

export type CategoryCompare = (typeof categoryCompares)[number];

export function isCategoryCompare(value: string): value is CategoryCompare {
  return (categoryCompares as readonly string[]).includes(value);
}

export interface CategoryComparison {
  readonly mode: CategoryCompare;
  /** Baseline spending per category id to feed into `ChangeChip`. */
  readonly amounts: ReadonlyMap<string, bigint>;
  /** Window months used for `"lastYear"` and `"previous"`, or null for `"average"`. */
  readonly fromMonth: string | null;
  readonly toMonth: string | null;
  /** Number of whole months averaged for `"average"`, or 0 otherwise. */
  readonly averageMonths: number;
}

const colourOrders = new WeakMap<ReportClient, Map<string, Promise<readonly string[]>>>();

/**
 * Category ids in the Spending view's series order for a currency's whole range. A loaded backup
 * never changes, so the order is computed once per client and currency; the cache is keyed on the
 * client, so it goes away with the client (a new or closed backup uses a different client).
 */
export function loadColourOrder(client: ReportClient, currency: string): Promise<readonly string[]> {
  let byCurrency = colourOrders.get(client);
  if (byCurrency === undefined) {
    byCurrency = new Map();
    colourOrders.set(client, byCurrency);
  }
  let order = byCurrency.get(currency);
  if (order === undefined) {
    const cache = byCurrency;
    order = loadMonthlySpending(client, currency).then((whole) => (whole?.series ?? []).map((series) => series.categoryId));
    cache.set(currency, order);
    order.catch(() => cache.delete(currency));
  }

  return order;
}

/** `null` when the period has no spending activity. */
export async function loadCategoryBreakdown(
  client: ReportClient,
  currency: string,
  period: { readonly startDate: string; readonly endDateExclusive: string },
): Promise<CategoryBreakdown | null> {
  const window = { ...period, currency };
  const [rows, totalMinor, colourOrder] = await Promise.all([
    runReport(client, "categoryActivity", window),
    runReport(client, "spendingTotal", window),
    loadColourOrder(client, currency),
  ]);
  if (rows.length === 0) {
    return null;
  }

  return { rows, totalMinor, colourOrder };
}

/** A category's name by id, for a category named in the address but absent from the period's list. */
export async function loadCategoryName(client: ReportClient, categoryID: string): Promise<string | null> {
  const rows = await queryOf(client)("SELECT name FROM categories WHERE id = ?", [categoryID]);
  const name = rows[0]?.["name"];

  return typeof name === "string" ? name : null;
}

/** Inclusive count of calendar months from `fromMonth` to `toMonth` (`YYYY-MM`). */
export function monthSpan(fromMonth: string, toMonth: string): number {
  const fromIndex = Number(fromMonth.slice(0, 4)) * 12 + (Number(fromMonth.slice(5, 7)) - 1);
  const toIndex = Number(toMonth.slice(0, 4)) * 12 + (Number(toMonth.slice(5, 7)) - 1);

  return Math.max(1, toIndex - fromIndex + 1);
}

/**
 * Loads the baseline amounts for the Categories "Compare with" selector (R27):
 * - `"lastYear"`: for a single month, the ported `yearOverYear` report's last-year figures; for a
 *   multi-month period, the same months a year earlier.
 * - `"previous"`: the preceding period of the same length in months.
 * - `"average"`: average over up to 12 whole months before the period (scaled by the period's
 *   month count so multi-month periods stay comparable).
 */
export async function loadCategoryComparison(
  client: ReportClient,
  currency: string,
  period: Period,
  mode: CategoryCompare,
  today: string,
): Promise<CategoryComparison> {
  const span = monthSpan(period.fromMonth, period.toMonth);
  if (mode === "lastYear") {
    if (period.key.startsWith("month:")) {
      const month = period.key.slice(6);
      const yoy = await runReport(client, "yearOverYear", { month, currency, today: effectiveTodayForMonth(month, today) });
      const amounts = new Map<string, bigint>();
      for (const row of yoy.rows) {
        if (BigInt(row.lastPeriodMinor) !== 0n) {
          amounts.set(row.categoryID, BigInt(row.lastPeriodMinor));
        }
      }

      return { mode, amounts, fromMonth: yoy.lastPeriod.month, toMonth: yoy.lastPeriod.month, averageMonths: 0 };
    }
    const fromMonth = addMonths(period.fromMonth, -12);
    const toMonth = addMonths(period.toMonth, -12);
    const rows = await runReport(client, "categoryActivity", {
      currency,
      startDate: `${fromMonth}-01`,
      endDateExclusive: nextMonthStart(toMonth),
    });
    const amounts = new Map(rows.map((row) => [row.categoryID, BigInt(row.netSpendingMinor)]));

    return { mode, amounts, fromMonth, toMonth, averageMonths: 0 };
  }

  if (mode === "previous") {
    const fromMonth = addMonths(period.fromMonth, -span);
    const toMonth = addMonths(period.toMonth, -span);
    const rows = await runReport(client, "categoryActivity", {
      currency,
      startDate: `${fromMonth}-01`,
      endDateExclusive: nextMonthStart(toMonth),
    });
    const amounts = new Map(rows.map((row) => [row.categoryID, BigInt(row.netSpendingMinor)]));

    return { mode, amounts, fromMonth, toMonth, averageMonths: 0 };
  }

  // "average": up to 12 whole months before `period.fromMonth`.
  const monthly = await loadMonthlySpending(client, currency);
  const current = today.slice(0, 7);
  const amounts = new Map<string, bigint>();
  if (monthly === null) {
    return { mode, amounts, fromMonth: null, toMonth: null, averageMonths: 0 };
  }
  const indices: number[] = [];
  monthly.months.forEach((month, index) => {
    if (month < period.fromMonth && month !== current) {
      indices.push(index);
    }
  });
  const recent = indices.slice(-12);
  if (recent.length === 0) {
    return { mode, amounts, fromMonth: null, toMonth: null, averageMonths: 0 };
  }
  for (const series of monthly.series) {
    const sum = recent.reduce((total, index) => total + BigInt(series.values[index] ?? 0), 0n);
    if (sum !== 0n) {
      amounts.set(series.categoryId, BigInt(roundedAverage(sum, recent.length)) * BigInt(span));
    }
  }

  return { mode, amounts, fromMonth: null, toMonth: null, averageMonths: recent.length };
}

export interface CategoryPayee {
  readonly payeeID: string | null;
  readonly name: string | null;
  readonly amountMinor: bigint;
  readonly transactionCount: number;
}

const categoryPayeesSql = `
SELECT
    t.payee_id AS payee_id,
    p.name AS payee_name,
    SUM(CASE e.side WHEN 'debit' THEN e.amount_minor ELSE -e.amount_minor END) AS amount_minor,
    COUNT(DISTINCT t.id) AS transaction_count
FROM ledger_entries e
JOIN ledger_accounts la ON la.id = e.ledger_account_id
JOIN transactions t ON t.id = e.transaction_id
LEFT JOIN transaction_reporting_dates trd ON trd.transaction_id = t.id
LEFT JOIN payees p ON p.id = t.payee_id
WHERE la.kind = 'expense_category'
    AND la.category_id = ?
    AND la.currency = ?
    AND t.type IN ('expense', 'refund')
    AND COALESCE(trd.reporting_date, t.transaction_date) >= ?
    AND COALESCE(trd.reporting_date, t.transaction_date) < ?
GROUP BY t.payee_id, p.name`;

function toBigIntChecked(raw: unknown): bigint {
  const value = typeof raw === "bigint" ? raw : typeof raw === "number" && Number.isInteger(raw) ? BigInt(raw) : null;
  if (value === null || value < int64Min || value > int64Max) {
    throw new ReportOverflowError();
  }

  return value;
}

/**
 * Payees that an expense category went to in a period (RD7 website-only query). Every transaction
 * (including split legs and refunds) is counted by its ledger entries on the category account, so
 * the amounts sum to `categoryActivity.netSpendingMinor`. Largest amount first, then name.
 */
export async function loadCategoryPayees(
  client: ReportClient,
  params: { readonly categoryID: string; readonly currency: string; readonly startDate: string; readonly endDateExclusive: string },
): Promise<readonly CategoryPayee[]> {
  assertCurrencyCode(params.currency);
  assertDateRange(params.startDate, params.endDateExclusive);
  const rows = await queryOf(client)(categoryPayeesSql, [params.categoryID, params.currency, params.startDate, params.endDateExclusive]);
  const out: CategoryPayee[] = [];
  for (const row of rows) {
    const payeeID = typeof row["payee_id"] === "string" ? row["payee_id"] : null;
    const name = typeof row["payee_name"] === "string" ? row["payee_name"] : null;
    const amountMinor = toBigIntChecked(row["amount_minor"]);
    const count = Number(row["transaction_count"] ?? 0);
    out.push({ payeeID, name, amountMinor, transactionCount: count });
  }
  out.sort((a, b) => {
    if (a.amountMinor !== b.amountMinor) {
      return a.amountMinor > b.amountMinor ? -1 : 1;
    }
    const na = a.name ?? "";
    const nb = b.name ?? "";
    if (na !== nb) {
      return na < nb ? -1 : 1;
    }
    const ia = a.payeeID ?? "";
    const ib = b.payeeID ?? "";

    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });

  return out;
}

export interface CategoryMonthBar {
  readonly month: string;
  readonly amountMinor: bigint;
}

export interface CategoryDetailData {
  readonly periodMinor: bigint;
  readonly transactionCount: number;
  /** Share of the period's total spending when positive, else null. */
  readonly share: number | null;
  /** Twelve calendar months ending at `period.toMonth`, oldest first. */
  readonly months: readonly CategoryMonthBar[];
  readonly twelveMonthsMinor: bigint;
  /** Average over the whole months with data in those twelve months; null when none. */
  readonly averageMinor: bigint | null;
  readonly averageMonths: number;
  readonly payees: readonly CategoryPayee[];
  readonly transactions: readonly CategoryTransaction[];
}

/** Loads the four figures, twelve monthly bars, payees and transactions for one category (R28). */
export async function loadCategoryDetail(
  client: ReportClient,
  currency: string,
  period: Period,
  categoryID: string,
  periodTotalMinor: Int,
  today: string,
): Promise<CategoryDetailData> {
  const query = { categoryID, currency, startDate: period.startDate, endDateExclusive: period.endDateExclusive };
  const [transactions, payees, monthly] = await Promise.all([
    runReport(client, "categoryTransactions", query),
    loadCategoryPayees(client, query),
    loadMonthlySpending(client, currency),
  ]);
  const periodMinor = transactions.reduce((sum, row) => sum + BigInt(row.amountMinor), 0n);
  const share = BigInt(periodTotalMinor) > 0n ? shareFraction(periodMinor, periodTotalMinor) : null;

  const firstMonth = addMonths(period.toMonth, -11);
  const twelve = monthRange(firstMonth, period.toMonth);
  const byMonth = new Map<string, bigint>();
  const series = monthly?.series.find((entry) => entry.categoryId === categoryID);
  if (monthly !== null && series !== undefined) {
    monthly.months.forEach((month, index) => {
      byMonth.set(month, BigInt(series.values[index] ?? 0));
    });
  }
  const months: CategoryMonthBar[] = twelve.map((month) => ({ month, amountMinor: byMonth.get(month) ?? 0n }));
  const twelveMonthsMinor = months.reduce((sum, bar) => sum + bar.amountMinor, 0n);

  const current = today.slice(0, 7);
  const ledgerStart = monthly?.months[0] ?? null;
  const whole = months.filter((bar) => bar.month !== current && (ledgerStart === null || bar.month >= ledgerStart));
  const wholeSum = whole.reduce((sum, bar) => sum + bar.amountMinor, 0n);

  return {
    periodMinor,
    transactionCount: transactions.length,
    share,
    months,
    twelveMonthsMinor,
    averageMinor: whole.length === 0 ? null : BigInt(roundedAverage(wholeSum, whole.length)),
    averageMonths: whole.length,
    payees,
    transactions,
  };
}
