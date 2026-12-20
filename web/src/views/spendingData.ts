// Data for the monthly spending view: per expense category and month, over the whole range of a
// currency's transactions, with months that have no activity filled with 0. Not ported from Swift.
import type { Int } from "../reports/columns";
import { roundedAverage } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { foldTrendActivity } from "../reports/trend";

export interface SpendingSeries {
  readonly categoryId: string;
  readonly name: string;
  /** Net spending per month (a refund month can be negative), aligned with `months`. */
  readonly values: readonly Int[];
}

export interface MonthlySpending {
  /** `YYYY-MM`, every month from the first to the last transaction month. */
  readonly months: readonly string[];
  /** Only categories with activity in the range, in the metadata's (id) order. */
  readonly series: readonly SpendingSeries[];
  /** `spendingTotal` over the whole range. */
  readonly totalMinor: Int;
}

/** Every month from `first` to `last` inclusive (both `YYYY-MM`). */
export function monthRange(first: string, last: string): readonly string[] {
  const months: string[] = [];
  let year = Number(first.slice(0, 4));
  let month = Number(first.slice(5, 7));
  for (;;) {
    const text = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
    if (text > last) {
      return months;
    }
    months.push(text);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
}

/** First day of the month after `month` (`YYYY-MM`): the exclusive end of a window. */
export function nextMonthStart(month: string): string {
  const [next] = monthRange(month, "9999-12").slice(1, 2);
  if (next === undefined) {
    throw new RangeError(`no month after ${month}`);
  }

  return `${next}-01`;
}

/** `null` when the currency has no transactions or no spending. */
export async function loadMonthlySpending(client: ReportClient, currency: string): Promise<MonthlySpending | null> {
  const bounds = await runReport(client, "transactionDateBounds", { currency });
  if (bounds === null) {
    return null;
  }
  const months = monthRange(bounds.first.slice(0, 7), bounds.last.slice(0, 7));
  const window = {
    startDate: `${bounds.first.slice(0, 7)}-01`,
    endDateExclusive: nextMonthStart(bounds.last.slice(0, 7)),
    currency,
  };
  const [metadata, activity, totalMinor] = await Promise.all([
    runReport(client, "trendCategoryMetadata", { currency, throughDate: bounds.last }),
    runReport(client, "trendLedgerActivity", window),
    runReport(client, "spendingTotal", window),
  ]);

  const perCategory = new Map<string, Map<string, bigint>>();
  for (const net of foldTrendActivity(activity)) {
    if (net.ledgerAccountKind !== "expense_category") {
      continue;
    }
    const byMonth = perCategory.get(net.categoryID) ?? new Map<string, bigint>();
    byMonth.set(net.month, (byMonth.get(net.month) ?? 0n) + BigInt(net.netMinor));
    perCategory.set(net.categoryID, byMonth);
  }
  const names = new Map(metadata.map((category) => [category.id, category.name]));
  const known = new Set(metadata.filter((category) => category.kind === "expense").map((category) => category.id));
  for (const id of perCategory.keys()) {
    if (!known.has(id)) {
      throw new Error(`spending in category ${id}, which the category metadata does not list as an expense`);
    }
  }

  const series: SpendingSeries[] = [];
  for (const category of metadata) {
    const byMonth = perCategory.get(category.id);
    if (byMonth === undefined) {
      continue;
    }
    series.push({
      categoryId: category.id,
      name: names.get(category.id) ?? category.id,
      values: months.map((month) => toInt(byMonth.get(month) ?? 0n)),
    });
  }
  if (series.length === 0) {
    return null;
  }

  return { months, series, totalMinor };
}

function toInt(value: bigint): Int {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

/** The range switch (RD12): the last 6, 12 or 24 months with data. The route carries it; 12M when absent. */
export const spendingRanges = ["6m", "12m", "24m"] as const;

export type SpendingRange = (typeof spendingRanges)[number];

export const defaultSpendingRange: SpendingRange = "12m";

const rangeLength: Readonly<Record<SpendingRange, number>> = { "6m": 6, "12m": 12, "24m": 24 };

/** The range a route parameter names, or the default. */
export function spendingRangeOf(value: string | undefined): SpendingRange {
  return spendingRanges.find((range) => range === value) ?? defaultSpendingRange;
}

/**
 * The last `range` months of `data`, ending at its latest month (fewer when there are fewer). Only
 * categories with activity in those months stay; `totalMinor` is left as the whole range's.
 */
export function rangeWindow(data: MonthlySpending, range: SpendingRange): MonthlySpending {
  const from = Math.max(0, data.months.length - rangeLength[range]);
  const series = data.series
    .map((entry) => ({ ...entry, values: entry.values.slice(from) }))
    .filter((entry) => entry.values.some((value) => BigInt(value) !== 0n));

  return { months: data.months.slice(from), series, totalMinor: data.totalMinor };
}

/** Each month's spending over every category, aligned with `months`. */
export function monthTotals(data: MonthlySpending): readonly bigint[] {
  return data.months.map((_, index) => data.series.reduce((sum, entry) => sum + BigInt(entry.values[index] ?? 0), 0n));
}

export interface MonthAmount {
  readonly month: string;
  readonly amountMinor: bigint;
}

export interface SpendingFigures {
  /** Every month in the window, the current one included. */
  readonly totalMinor: bigint;
  /** Over whole months only (RD12: the current month is "so far"); null when there is none. */
  readonly averageMinor: bigint | null;
  readonly wholeMonths: number;
  /** The biggest and smallest whole month (the earliest on a tie); null when there is none. */
  readonly biggest: MonthAmount | null;
  readonly smallest: MonthAmount | null;
  /** The window's month that is `today`'s, which is not whole yet; null when the window ends earlier. */
  readonly soFar: string | null;
}

/** The four figures of a window (Design details, Spending by category). */
export function spendingFigures(data: MonthlySpending, today: string): SpendingFigures {
  const totals = monthTotals(data);
  const current = today.slice(0, 7);
  const whole: MonthAmount[] = [];
  data.months.forEach((month, index) => {
    if (month !== current) {
      whole.push({ month, amountMinor: totals[index] ?? 0n });
    }
  });
  let biggest: MonthAmount | null = null;
  let smallest: MonthAmount | null = null;
  for (const entry of whole) {
    if (biggest === null || entry.amountMinor > biggest.amountMinor) {
      biggest = entry;
    }
    if (smallest === null || entry.amountMinor < smallest.amountMinor) {
      smallest = entry;
    }
  }
  const wholeTotal = whole.reduce((sum, entry) => sum + entry.amountMinor, 0n);

  return {
    totalMinor: totals.reduce((sum, amount) => sum + amount, 0n),
    averageMinor: whole.length === 0 ? null : BigInt(roundedAverage(wholeTotal, whole.length)),
    wholeMonths: whole.length,
    biggest,
    smallest,
    soFar: data.months.includes(current) ? current : null,
  };
}

export interface CategoryMonth {
  readonly categoryId: string;
  readonly name: string;
  readonly amountMinor: bigint;
  /** The category's average over the window's other whole months; null when there is none. */
  readonly averageMinor: bigint | null;
}

/**
 * One month beside the chart: each category with spending that month, largest first (then name),
 * against its own average over the window's other whole months (not the month itself, and never the
 * month in progress).
 */
export function monthBreakdown(data: MonthlySpending, month: string, today: string): readonly CategoryMonth[] {
  const at = data.months.indexOf(month);
  if (at < 0) {
    return [];
  }
  const current = today.slice(0, 7);
  const others = data.months.map((m, index) => (m !== month && m !== current ? index : -1)).filter((index) => index >= 0);
  const rows: CategoryMonth[] = [];
  for (const entry of data.series) {
    const amount = BigInt(entry.values[at] ?? 0);
    if (amount === 0n) {
      continue;
    }
    const sum = others.reduce((total, index) => total + BigInt(entry.values[index] ?? 0), 0n);
    rows.push({ categoryId: entry.categoryId, name: entry.name, amountMinor: amount, averageMinor: others.length === 0 ? null : BigInt(roundedAverage(sum, others.length)) });
  }

  return rows.sort((a, b) => (a.amountMinor === b.amountMinor ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.amountMinor > b.amountMinor ? -1 : 1));
}

export interface HeatRow {
  readonly categoryId: string;
  readonly name: string;
  /** Net spending per month, aligned with `HeatTableData.months`. */
  readonly values: readonly bigint[];
  /** Sum across `values`. */
  readonly totalMinor: bigint;
  /** Largest positive value across `values` (0n when none is positive), for cell shading. */
  readonly maxMinor: bigint;
}

export interface HeatTableData {
  /** Up to the last `maxMonths` months of the window, oldest first. */
  readonly months: readonly string[];
  /** Categories with activity in those months, largest total first (then name). */
  readonly rows: readonly HeatRow[];
  /** Column totals aligned with `months`; equals `monthTotals` for the same months. */
  readonly totals: readonly bigint[];
  readonly grandTotalMinor: bigint;
}

/** Last `maxMonths` (default 6) of `data` shaped for the heat table (R24). */
export function heatTableData(data: MonthlySpending, maxMonths = 6): HeatTableData {
  const from = Math.max(0, data.months.length - maxMonths);
  const months = data.months.slice(from);
  const rows: HeatRow[] = [];
  for (const entry of data.series) {
    const values = entry.values.slice(from).map((value) => BigInt(value));
    if (!values.some((value) => value !== 0n)) {
      continue;
    }
    const totalMinor = values.reduce((sum, value) => sum + value, 0n);
    const maxMinor = values.reduce((best, value) => (value > best ? value : best), 0n);
    rows.push({ categoryId: entry.categoryId, name: entry.name, values, totalMinor, maxMinor });
  }
  rows.sort((a, b) => (a.totalMinor === b.totalMinor ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.totalMinor > b.totalMinor ? -1 : 1));
  const totals = months.map((_, index) => rows.reduce((sum, row) => sum + (row.values[index] ?? 0n), 0n));
  const grandTotalMinor = totals.reduce((sum, total) => sum + total, 0n);

  return { months, rows, totals, grandTotalMinor };
}
