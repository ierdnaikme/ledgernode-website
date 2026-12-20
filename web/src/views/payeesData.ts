// Pure helpers and loader for the Payees view (YD6).
import { ledgerFold } from "../db/fold";
import { queryOf } from "../entry/choices";
import { effectiveReportingDateSql } from "../reports/reportingQueries";
import { ReportOverflowError } from "../reports/errors";
import { int64Max, int64Min } from "../reports/trend";
import { addMonths, daysIn } from "./dashboardData";
import { formatCount } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { Int } from "../reports/columns";
import type { PayeeSpendingSnapshot } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";

/** How many payees the share bar names; the rest are "Everyone else" (R19). */
export const sharePayeeLimit = 5;

/**
 * One payee's share of the period's net spending, clamped to 0..1 (Swift `ReportsPayeeShareRow`).
 * Zero when the period's net spending is zero or negative.
 */
export function shareFraction(netSpendingMinor: Int, periodNetSpendingMinor: Int): number {
  if (BigInt(periodNetSpendingMinor) <= 0n) {
    return 0;
  }
  const raw = Number(netSpendingMinor) / Number(periodNetSpendingMinor);

  return Math.min(Math.max(raw, 0), 1);
}

/** Filters loaded payee rows using `ledgerFold` (case-, diacritic- and width-insensitive). */
export function filterPayees<T extends { readonly name: string }>(rows: readonly T[], query: string): readonly T[] {
  const folded = ledgerFold(query.trim());
  if (folded === "") {
    return rows;
  }

  return rows.filter((row) => ledgerFold(row.name).includes(folded));
}

/** How the payee list is ordered: the report's own order (net spending, largest first), payments, change or name. */
export const payeeSorts = ["amount", "payments", "change", "name"] as const;

export type PayeeSort = (typeof payeeSorts)[number];

export function isPayeeSort(value: string): value is PayeeSort {
  return (payeeSorts as readonly string[]).includes(value);
}

interface SortablePayee {
  readonly payeeID: string;
  readonly name: string;
  readonly netSpendingMinor: Int;
  readonly transactionCount: Int;
}

function compareInt(a: Int, b: Int): number {
  const x = BigInt(a);
  const y = BigInt(b);

  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Orders payee rows. "amount" keeps the report's order (net spending, largest first). "payments" is
 * the most payments first, then the larger amount; "change" is the largest rise against the previous
 * period first (a payee absent from `previous` rose from zero); "name" is A to Z, folded with
 * `ledgerFold`. Ties end on the payee id, so the order never depends on the input order.
 */
export function sortPayees<T extends SortablePayee>(rows: readonly T[], sort: PayeeSort, previous: ReadonlyMap<string, bigint> = new Map()): readonly T[] {
  if (sort === "amount") {
    return rows;
  }
  const byId = (a: T, b: T): number => (a.payeeID < b.payeeID ? -1 : a.payeeID > b.payeeID ? 1 : 0);
  const rise = (row: T): bigint => BigInt(row.netSpendingMinor) - (previous.get(row.payeeID) ?? 0n);
  const compare =
    sort === "payments"
      ? (a: T, b: T): number => compareInt(b.transactionCount, a.transactionCount) || compareInt(b.netSpendingMinor, a.netSpendingMinor) || byId(a, b)
      : sort === "change"
        ? (a: T, b: T): number => compareInt(rise(b), rise(a)) || byId(a, b)
        : (a: T, b: T): number => {
          const x = ledgerFold(a.name);
          const y = ledgerFold(b.name);

          return (x < y ? -1 : x > y ? 1 : 0) || byId(a, b);
        };

  return [...rows].sort(compare);
}

/**
 * A payee's name by id, for a payee the address names but the period's list does not hold (picked
 * through "Jump to" or before a period change). Null when no such payee exists.
 */
export async function loadPayeeName(client: ReportClient, payeeID: string): Promise<string | null> {
  const rows = await queryOf(client)("SELECT name FROM payees WHERE id = ?", [payeeID]);
  const name = rows[0]?.["name"];

  return typeof name === "string" ? name : null;
}

/** The date `months` calendar months from `date` (`YYYY-MM-DD`), its day clamped to the month's length. */
export function shiftDate(date: string, months: number): string {
  const month = addMonths(date.slice(0, 7), months);
  const day = Math.min(Number(date.slice(8, 10)), daysIn(month));

  return `${month}-${String(day).padStart(2, "0")}`;
}

/** The day before `date` (`YYYY-MM-DD`). */
export function dayBefore(date: string): string {
  const day = Number(date.slice(8, 10));
  if (day > 1) {
    return `${date.slice(0, 8)}${String(day - 1).padStart(2, "0")}`;
  }
  const month = addMonths(date.slice(0, 7), -1);

  return `${month}-${String(daysIn(month)).padStart(2, "0")}`;
}

function nextDay(isoDate: string): string {
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day + 1);

  return `${String(utc.getUTCFullYear()).padStart(4, "0")}-${String(utc.getUTCMonth() + 1).padStart(2, "0")}-${String(utc.getUTCDate()).padStart(2, "0")}`;
}

export interface DateWindow {
  readonly startDate: string;
  readonly endDateExclusive: string;
}

/**
 * Resolves a period's window for Payees against `today` (YD6): when `today` falls inside
 * `[startDate, endDateExclusive)`, the window ends the day after `today` (matching the phone's
 * `PayeeSpendingPeriod.dateRange`). Past windows and windows starting after `today` stay whole.
 */
export function payeeWindow(period: DateWindow, today: string): DateWindow {
  if (period.startDate <= today && today < period.endDateExclusive) {
    return { startDate: period.startDate, endDateExclusive: nextDay(today) };
  }

  return { startDate: period.startDate, endDateExclusive: period.endDateExclusive };
}

/** How many calendar months `fromMonth` to `toMonth` cover, both included. */
export function monthCount(fromMonth: string, toMonth: string): number {
  const index = (month: string): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));

  return index(toMonth) - index(fromMonth) + 1;
}

/**
 * The period of the same length just before `window` (R19's change chip): the window moved back by
 * the `months` the period covers, so a month compares with the month before, Last 12 months with the
 * twelve before, and a month in progress (ending the day after today) with the same days of the month
 * before.
 */
export function previousWindow(window: DateWindow, months: number): DateWindow {
  return { startDate: shiftDate(window.startDate, -months), endDateExclusive: shiftDate(window.endDateExclusive, -months) };
}

/** The `count` whole months before the window's end (RD9), oldest first: those before its end's month. */
export function wholeMonthsBefore(endDateExclusive: string, count: number): readonly string[] {
  const endMonth = endDateExclusive.slice(0, 7);

  return Array.from({ length: count }, (_, index) => addMonths(endMonth, index - count));
}

/** How many whole months "Paid every month" looks at (RD9). */
export const everyMonthCount = 3;

/** How many months before the period "New" looks at (R19). */
export const newLookbackMonths = 12;

/** One payee's net spending in one month. */
export interface PayeeMonth {
  readonly payeeID: string;
  /** `YYYY-MM`. */
  readonly month: string;
  readonly netSpendingMinor: bigint;
}

/**
 * Each payee's net spending per month in `[startDate, endDateExclusive)` (RD7: the website's own
 * query). It counts what `payeeActivitySql` counts (expense category entries of expenses and refunds,
 * by the effective reporting date, payees that exist), split by month.
 */
export const payeeMonthsSql = `
SELECT
    payees.id AS payee_id,
    substr(${effectiveReportingDateSql}, 1, 7) AS month,
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS net_spending_minor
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
GROUP BY payees.id, month
ORDER BY payees.id, month`;

function minor(value: unknown): bigint {
  const amount = typeof value === "bigint" ? value : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : null;
  if (amount === null || amount < int64Min || amount > int64Max) {
    throw new ReportOverflowError();
  }

  return amount;
}

export async function loadPayeeMonths(client: ReportClient, currency: string, window: DateWindow): Promise<readonly PayeeMonth[]> {
  const rows = await queryOf(client)(payeeMonthsSql, [currency, window.startDate, window.endDateExclusive]);

  return rows.map((row) => ({ payeeID: String(row["payee_id"]), month: String(row["month"]), netSpendingMinor: minor(row["net_spending_minor"]) }));
}

/**
 * Each payee's net spending per category in `[startDate, endDateExclusive)` (P8: the website's own
 * query), counted as `payeeMonthsSql` counts, for the category a payee is usually paid under.
 */
export const payeeCategoriesSql = `
SELECT
    payees.id AS payee_id,
    categories.id AS category_id,
    categories.name AS category_name,
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS net_spending_minor
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN categories
    ON categories.id = ledger_accounts.category_id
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
GROUP BY payees.id, categories.id, categories.name
ORDER BY payees.id, categories.id`;

export interface PayeeCategory {
  readonly payeeID: string;
  readonly categoryID: string;
  readonly name: string;
  readonly netSpendingMinor: bigint;
}

/**
 * The category each payee is usually paid under: the one with the most net spending, ties broken by
 * the category's id so the answer never depends on row order. A payee with nothing above zero has none.
 */
export function usualCategories(rows: readonly PayeeCategory[]): ReadonlyMap<string, string> {
  const best = new Map<string, PayeeCategory>();
  for (const row of rows) {
    if (row.netSpendingMinor <= 0n) {
      continue;
    }
    const current = best.get(row.payeeID);
    if (
      current === undefined ||
      row.netSpendingMinor > current.netSpendingMinor ||
      (row.netSpendingMinor === current.netSpendingMinor && row.categoryID < current.categoryID)
    ) {
      best.set(row.payeeID, row);
    }
  }

  return new Map([...best].map(([payeeID, row]) => [payeeID, row.name]));
}

export async function loadPayeeCategories(client: ReportClient, currency: string, window: DateWindow): Promise<readonly PayeeCategory[]> {
  const rows = await queryOf(client)(payeeCategoriesSql, [currency, window.startDate, window.endDateExclusive]);

  return rows.map((row) => ({
    payeeID: String(row["payee_id"]),
    categoryID: String(row["category_id"]),
    name: String(row["category_name"]),
    netSpendingMinor: minor(row["net_spending_minor"]),
  }));
}

export interface PayeeMarks {
  /** Net spending in each of the `everyMonthCount` whole months before the period's end (RD9). */
  readonly everyMonth: ReadonlySet<string>;
  /** No expense or refund in the `newLookbackMonths` months before the period. */
  readonly isNew: ReadonlySet<string>;
}

/**
 * Marks payees from their monthly spending. `months` must cover the lookback before `startMonth`
 * and the whole months before the period's end. A payee's every-month mark needs net spending above
 * zero in each of those months; "new" means no month with an expense or refund in the lookback.
 */
export function markPayees(months: readonly PayeeMonth[], startMonth: string, endDateExclusive: string): PayeeMarks {
  const whole = wholeMonthsBefore(endDateExclusive, everyMonthCount);
  const lookbackStart = addMonths(startMonth, -newLookbackMonths);
  const paidIn = new Map<string, Set<string>>();
  const seenBefore = new Set<string>();
  const payees = new Set<string>();
  for (const row of months) {
    payees.add(row.payeeID);
    if (row.netSpendingMinor > 0n) {
      const set = paidIn.get(row.payeeID) ?? new Set<string>();
      set.add(row.month);
      paidIn.set(row.payeeID, set);
    }
    if (row.month >= lookbackStart && row.month < startMonth) {
      seenBefore.add(row.payeeID);
    }
  }
  const everyMonth = new Set([...payees].filter((id) => whole.every((month) => paidIn.get(id)?.has(month) === true)));
  const isNew = new Set([...payees].filter((id) => !seenBefore.has(id)));

  return { everyMonth, isNew };
}

/** The list's filters: all payees, those paid every month (RD9), or new ones. */
export const payeeFilters = ["all", "everyMonth", "new"] as const;

export type PayeeFilter = (typeof payeeFilters)[number];

export function keepPayee(filter: PayeeFilter, payeeID: string, marks: PayeeMarks): boolean {
  return filter === "all" || (filter === "everyMonth" ? marks.everyMonth.has(payeeID) : marks.isNew.has(payeeID));
}

/** "1 payee" / "34 payees". */
export function payeesText(count: number, locale: string): string {
  return count === 1 ? t("payees.count.one") : t("payees.count.other", { count: formatCount(count, locale) });
}

/** "1 payment" / "4 payments", matching the phone's `reports.payees.payments`. */
export function paymentsText(count: Int, locale: string): string {
  return count === 1 || count === 1n
    ? t("payees.payments.one")
    : t("payees.payments.other", { count: formatCount(count, locale) });
}

export function loadPayees(
  client: ReportClient,
  currency: string,
  period: DateWindow,
  today: string,
): Promise<PayeeSpendingSnapshot> {
  return runReport(client, "payeeSpending", { currency, ...payeeWindow(period, today) });
}

export interface PayeesPeriod extends DateWindow {
  /** First and last month covered, `YYYY-MM`. */
  readonly fromMonth: string;
  readonly toMonth: string;
}

export interface PayeesPage {
  readonly snapshot: PayeeSpendingSnapshot;
  /** The window the snapshot covers (`payeeWindow`). */
  readonly window: DateWindow;
  /** The previous period of the same length, and each payee's net spending in it (positive only). */
  readonly previousWindow: DateWindow;
  readonly previous: ReadonlyMap<string, bigint>;
  readonly marks: PayeeMarks;
  /** Each listed payee's usual category name in the period (`usualCategories`). */
  readonly usual: ReadonlyMap<string, string>;
}

/** Everything the Payees view shows for a period: the period, the one before it, and the marks. */
export async function loadPayeesPage(client: ReportClient, currency: string, period: PayeesPeriod, today: string): Promise<PayeesPage> {
  const window = payeeWindow(period, today);
  const before = previousWindow(window, monthCount(period.fromMonth, period.toMonth));
  const firstWhole = wholeMonthsBefore(window.endDateExclusive, everyMonthCount)[0] ?? period.fromMonth;
  const lookback = addMonths(period.fromMonth, -newLookbackMonths);
  const monthsStart = `${lookback < firstWhole ? lookback : firstWhole}-01`;
  const [snapshot, earlier, months, categories] = await Promise.all([
    runReport(client, "payeeSpending", { currency, ...window }),
    runReport(client, "payeeSpending", { currency, ...before }),
    loadPayeeMonths(client, currency, { startDate: monthsStart, endDateExclusive: window.endDateExclusive }),
    loadPayeeCategories(client, currency, window),
  ]);

  return {
    snapshot,
    window,
    previousWindow: before,
    previous: new Map(earlier.rows.map((row) => [row.payeeID, BigInt(row.netSpendingMinor)])),
    marks: markPayees(months, period.fromMonth, window.endDateExclusive),
    usual: usualCategories(categories),
  };
}
