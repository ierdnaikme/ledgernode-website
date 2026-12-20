// Data for the Dashboard. The figures come from the ported reports (netWorthHistory, spendingTotal, incomeTotal, categoryActivity, payeeSpending, accountBalances, transactionMonths)
// and the Transactions list. What no report gives is the website's own (RD7) and is defined here:
// `dailySpending` (spending per reporting day, summed as `spendingTotal` sums) and the income per
// category (summed as `incomeTotal` sums). Neither joins registry.ts or spec/. Dates are strings
// (trap T5); sums are BigInt within signed 64-bit (`checkedSum`).
import { queryOf } from "../entry/choices";
import type { AccountType } from "../reports/balanceReports";
import { effectiveReportingDateSql } from "../reports/reportingQueries";
import { bindWindow } from "../reports/reportingReports";
import { checkedSum, roundedAverage } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { type Change, changeOf } from "./Figures";
import type { SortChoice } from "./filters";
import { loadTransactions, type TransactionRow } from "./transactionsQuery";

// ---- Months, as strings ----

/** `month` (`YYYY-MM`) moved by `delta` months. */
export function addMonths(month: string, delta: number): string {
  const index = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + delta;
  const year = Math.floor(index / 12);

  return `${String(year).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** The number of days in `month` (`YYYY-MM`). */
export function daysIn(month: string): number {
  // Day 0 of the next month is the last day of this one; UTC, so no time zone can move it.
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
}

function day(month: string, n: number): string {
  return `${month}-${String(n).padStart(2, "0")}`;
}

export interface DashboardMonth {
  /** The month shown, `YYYY-MM`. */
  readonly month: string;
  /** True when it is not today's month because today's month has no transactions (RD13). */
  readonly fallback: boolean;
  /** True when it is today's month: its figures run to today ("so far"). */
  readonly current: boolean;
  /** The months the stepper moves through: those with transactions, newest first. */
  readonly months: readonly string[];
}

/**
 * The month to show (RD13). A requested month with data wins. Otherwise today's month; if it has no
 * transactions in the currency, the latest month before it that has some (or, with only future
 * months, the earliest of them). Null when the currency has no transactions at all.
 */
export function chooseMonth(months: readonly string[], today: string, requested: string | null = null): DashboardMonth | null {
  if (months.length === 0) {
    return null;
  }
  const todayMonth = today.slice(0, 7);
  const pick = (month: string): DashboardMonth => ({ month, fallback: month !== todayMonth && requested === null, current: month === todayMonth, months });
  if (requested !== null && months.includes(requested)) {
    return pick(requested);
  }
  if (requested !== null) {
    return chooseMonth(months, today, null);
  }
  if (months.includes(todayMonth)) {
    return pick(todayMonth);
  }
  const before = months.find((month) => month < todayMonth);

  return pick(before ?? months[months.length - 1]!);
}

/** The window a month's figures cover: the whole month, or up to and including today in today's month. */
export function monthWindow(choice: Pick<DashboardMonth, "month" | "current">, today: string): { readonly startDate: string; readonly endDateExclusive: string; readonly lastDay: number } {
  const lastDay = choice.current ? Number(today.slice(8, 10)) : daysIn(choice.month);

  return {
    startDate: day(choice.month, 1),
    endDateExclusive: lastDay === daysIn(choice.month) ? day(addMonths(choice.month, 1), 1) : day(choice.month, lastDay + 1),
    lastDay,
  };
}

// ---- Daily spending (website-only, RD7) ----

/** Spending per reporting day: the `expense_category` entries of `expense` and `refund` transactions, as `spendingTotal`. */
export const dailySpendingSql = `
SELECT
    ${effectiveReportingDateSql} AS day,
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS spending_minor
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
GROUP BY ${effectiveReportingDateSql}
ORDER BY day`;

export interface DaySpending {
  /** `YYYY-MM-DD`. */
  readonly date: string;
  readonly spendingMinor: bigint;
}

/** Spending per reporting day in the window, days with activity only, ascending. */
export async function dailySpending(client: ReportClient, window: { readonly currency: string; readonly startDate: string; readonly endDateExclusive: string }): Promise<readonly DaySpending[]> {
  const rows = await queryOf(client)(dailySpendingSql, [...bindWindow(window)]);

  return rows.map((row) => ({ date: String(row.day), spendingMinor: BigInt(row.spending_minor as number | bigint) }));
}

/** The running total at the end of each day 1..`lastDay` of `month`: the chart's line. */
export function cumulativeByDay(days: readonly DaySpending[], month: string, lastDay: number): readonly bigint[] {
  const out: bigint[] = [];
  let running = 0n;
  for (let n = 1; n <= lastDay; n++) {
    const date = day(month, n);
    running = checkedSum([running, ...days.filter((d) => d.date === date).map((d) => d.spendingMinor)]);
    out.push(running);
  }

  return out;
}

// ---- Income by category (website-only, RD7) ----

/** Income per income category: the `income_category` entries of `income` transactions, as `incomeTotal`. */
export const incomeByCategorySql = `
SELECT
    categories.id AS category_id,
    categories.name AS name,
    SUM(CASE ledger_entries.side
        WHEN 'credit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS income_minor,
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
WHERE ledger_accounts.kind = 'income_category'
    AND ledger_accounts.currency = ?
    AND transactions.type = 'income'
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?
GROUP BY categories.id, categories.name
ORDER BY income_minor DESC, categories.name COLLATE NOCASE, categories.id`;

/** Income transactions in the window (a split income counts once). */
const incomeCountSql = `
SELECT COUNT(DISTINCT transactions.id) AS transaction_count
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

export interface IncomeSource {
  readonly categoryID: string;
  readonly name: string;
  readonly incomeMinor: bigint;
  readonly transactionCount: number;
}

export async function incomeByCategory(client: ReportClient, window: { readonly currency: string; readonly startDate: string; readonly endDateExclusive: string }): Promise<readonly IncomeSource[]> {
  const rows = await queryOf(client)(incomeByCategorySql, [...bindWindow(window)]);

  return rows.map((row) => ({
    categoryID: String(row.category_id),
    name: String(row.name),
    incomeMinor: BigInt(row.income_minor as number | bigint),
    transactionCount: Number(row.transaction_count),
  }));
}

// ---- The Dashboard ----

export interface DashboardFigures {
  readonly netWorthMinor: bigint;
  /** Net worth now (or at the month's end) minus at the end of the month before. */
  readonly netWorthChangeMinor: bigint;
  readonly spentMinor: bigint;
  /** Spending of the month before up to the same day (its whole month when the shown month is complete). */
  readonly spentSameDayLastMonthMinor: bigint;
  /** The whole month before: the progress bar's full length. */
  readonly spentLastMonthMinor: bigint;
  readonly incomeMinor: bigint;
  readonly incomeCount: number;
  /** The largest income source, or null without income. */
  readonly largestSource: IncomeSource | null;
  /** Income minus spending ("Left over"). */
  readonly leftOverMinor: bigint;
  /** Left over as a fraction of income; null without income. */
  readonly leftOverShare: number | null;
}

export interface TopCategory {
  readonly categoryID: string;
  readonly name: string;
  readonly tint: string | null;
  readonly spentMinor: bigint;
  /** The average month over up to six months before with data; null when there were none (shown as "new"). */
  readonly averageMinor: bigint | null;
}

/** Most-spent expense category per payee in the shown window, for the Top payees subtitle. */
const payeeTopCategorySql = `
SELECT
    transactions.payee_id AS payee_id,
    categories.name AS category_name,
    SUM(CASE ledger_entries.side
        WHEN 'debit' THEN ledger_entries.amount_minor
        ELSE -ledger_entries.amount_minor
    END) AS spending_minor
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
    AND transactions.payee_id IS NOT NULL
    AND ${effectiveReportingDateSql} >= ?
    AND ${effectiveReportingDateSql} < ?
GROUP BY transactions.payee_id, categories.id, categories.name
ORDER BY transactions.payee_id, spending_minor DESC, categories.name COLLATE NOCASE`;

export interface TopPayee {
  readonly payeeID: string;
  readonly name: string;
  readonly spentMinor: bigint;
  readonly transactionCount: number;
  /** The category the payee spent most in during the shown month, or null when none. */
  readonly usualCategory: string | null;
}

export interface AccountPreview {
  readonly id: string;
  readonly name: string;
  readonly type: AccountType;
  readonly balanceMinor: bigint;
  readonly isDefault?: boolean;
}

export interface Dashboard {
  readonly choice: DashboardMonth;
  /** The shown window; `lastDay` is the last day it covers. */
  readonly window: { readonly startDate: string; readonly endDateExclusive: string; readonly lastDay: number };
  readonly figures: DashboardFigures;
  /** Daily net worth points over the shown month (starting from end of the previous month), for the sparkline. */
  readonly netWorthTrend: readonly bigint[];
  /** Cumulative spending per day of the shown month up to `lastDay`. */
  readonly spendingByDay: readonly bigint[];
  /** Cumulative spending per day of the whole month before. */
  readonly previousByDay: readonly bigint[];
  readonly topCategories: readonly TopCategory[];
  readonly topPayees: readonly TopPayee[];
  readonly accounts: readonly AccountPreview[];
  /** How many more accounts in the currency the preview leaves out. */
  readonly moreAccounts: number;
  readonly recent: readonly TransactionRow[];
}

/** A top category against its average month: "+31%", "−9%", "as usual" within ±5%, or "new". */
export function versusAverage(category: Pick<TopCategory, "spentMinor" | "averageMinor">): Change {
  return changeOf(category.spentMinor, category.averageMinor);
}

export const topLimit = 5;
export const recentLimit = 6;
/** How many months before the shown one the category averages look back. */
export const averageMonths = 6;

const newestFirst: SortChoice = { key: "date", direction: "descending" };

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/** The five largest accounts by absolute balance, and how many more there are. */
export function accountsPreview<T extends { readonly name: string; readonly balanceMinor: bigint }>(accounts: readonly T[]): { readonly shown: readonly T[]; readonly more: number } {
  const sorted = [...accounts].sort((a, b) => {
    const left = abs(a.balanceMinor);
    const right = abs(b.balanceMinor);

    return left === right ? a.name.localeCompare(b.name) : left > right ? -1 : 1;
  });

  return { shown: sorted.slice(0, topLimit), more: Math.max(0, sorted.length - topLimit) };
}

/** The share of `part` in `whole` as a fraction, or null when `whole` is not positive. */
function share(part: bigint, whole: bigint): number | null {
  return whole > 0n ? Number((part * 10_000n) / whole) / 10_000 : null;
}

/**
 * Everything the Dashboard shows for one currency. `today` is `YYYY-MM-DD` in the browser's calendar;
 * `requested` is a month from the stepper. Null when the currency has no transactions.
 */
export async function loadDashboard(client: ReportClient, currency: string, today: string, requested: string | null = null): Promise<Dashboard | null> {
  const months = await runReport(client, "transactionMonths", { currency });
  const choice = chooseMonth(months, today, requested);
  if (choice === null) {
    return null;
  }
  const window = monthWindow(choice, today);
  const shown = { currency, startDate: window.startDate, endDateExclusive: window.endDateExclusive };
  const previous = addMonths(choice.month, -1);
  const previousLastDay = Math.min(window.lastDay, daysIn(previous));
  const previousWhole = { currency, startDate: day(previous, 1), endDateExclusive: day(choice.month, 1) };
  const previousSameDay = {
    currency,
    startDate: day(previous, 1),
    endDateExclusive: previousLastDay === daysIn(previous) ? day(choice.month, 1) : day(previous, previousLastDay + 1),
  };
  // The months with data among the six before, for the category averages.
  const averageStart = addMonths(choice.month, -averageMonths);
  const averageCount = months.filter((month) => month >= averageStart && month < choice.month).length;

  const [
    netWorth,
    spent,
    spentSameDay,
    spentLastMonth,
    income,
    sources,
    incomeCount,
    days,
    previousDays,
    categories,
    history,
    payees,
    payeeCategories,
    balances,
    defaultAccounts,
    recent,
  ] = await Promise.all([
    runReport(client, "netWorthHistory", {
      currency,
      startDate: day(previous, daysIn(previous)),
      endDate: day(choice.month, window.lastDay),
      includeArchived: false,
    }),
    runReport(client, "spendingTotal", shown),
    runReport(client, "spendingTotal", previousSameDay),
    runReport(client, "spendingTotal", previousWhole),
    runReport(client, "incomeTotal", shown),
    incomeByCategory(client, shown),
    queryOf(client)(incomeCountSql, [...bindWindow(shown)]),
    dailySpending(client, shown),
    dailySpending(client, previousWhole),
    runReport(client, "categoryActivity", shown),
    averageCount === 0
      ? Promise.resolve([])
      : runReport(client, "categoryActivity", { currency, startDate: day(averageStart, 1), endDateExclusive: day(choice.month, 1) }),
    runReport(client, "payeeSpending", shown),
    queryOf(client)(payeeTopCategorySql, [...bindWindow(shown)]),
    runReport(client, "accountBalances", { includeArchived: false }),
    queryOf(client)("SELECT id FROM user_accounts WHERE is_default = 1"),
    loadTransactions(client, {
      filters: [{ key: 0, field: "currency", op: "is", values: [currency] }],
      search: "",
      sort: newestFirst,
      limit: recentLimit,
    }),
  ]);

  const first = netWorth[0]?.balanceMinor ?? 0;
  const last = netWorth[netWorth.length - 1]?.balanceMinor ?? 0;
  const incomeMinor = BigInt(income);
  const spentMinor = BigInt(spent);
  const leftOverMinor = checkedSum([incomeMinor, -spentMinor]);
  const before = new Map(history.map((row) => [row.categoryID, BigInt(row.netSpendingMinor)]));
  const defaultIds = new Set(defaultAccounts.map((row) => String(row.id)));
  const topCategoryByPayee = new Map<string, string>();
  for (const row of payeeCategories) {
    const pid = String(row.payee_id);
    if (!topCategoryByPayee.has(pid) && BigInt(row.spending_minor as number | bigint) > 0n) {
      topCategoryByPayee.set(pid, String(row.category_name));
    }
  }

  return {
    choice,
    window,
    figures: {
      netWorthMinor: BigInt(last),
      netWorthChangeMinor: checkedSum([last, -BigInt(first)]),
      spentMinor,
      spentSameDayLastMonthMinor: BigInt(spentSameDay),
      spentLastMonthMinor: BigInt(spentLastMonth),
      incomeMinor,
      incomeCount: Number(incomeCount[0]?.transaction_count ?? 0),
      largestSource: sources.find((source) => source.incomeMinor > 0n) ?? null,
      leftOverMinor,
      leftOverShare: share(leftOverMinor, incomeMinor),
    },
    netWorthTrend: netWorth.map((point) => BigInt(point.balanceMinor)),
    spendingByDay: cumulativeByDay(days, choice.month, window.lastDay),
    previousByDay: cumulativeByDay(previousDays, previous, daysIn(previous)),
    topCategories: categories
      .filter((row) => BigInt(row.netSpendingMinor) > 0n)
      .slice(0, topLimit)
      .map((row) => {
        const total = before.get(row.categoryID);

        return {
          categoryID: row.categoryID,
          name: row.name,
          tint: row.tint,
          spentMinor: BigInt(row.netSpendingMinor),
          averageMinor: total === undefined || averageCount === 0 ? null : BigInt(roundedAverage(total, averageCount)),
        };
      }),
    topPayees: payees.rows.slice(0, topLimit).map((row) => ({
      payeeID: row.payeeID,
      name: row.name,
      spentMinor: BigInt(row.netSpendingMinor),
      transactionCount: Number(row.transactionCount),
      usualCategory: topCategoryByPayee.get(row.payeeID) ?? null,
    })),
    ...(() => {
      const preview = accountsPreview(
        balances
          .filter((account) => account.currency === currency)
          .map((account) => ({
            id: account.id,
            name: account.name,
            type: account.type,
            balanceMinor: BigInt(account.balanceMinor),
            isDefault: defaultIds.has(account.id),
          })),
      );

      return { accounts: preview.shown, moreAccounts: preview.more };
    })(),
    recent: recent.rows,
  };
}
