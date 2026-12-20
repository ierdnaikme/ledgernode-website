// Data for the income against spending view: per month over the whole range of a currency's
// transactions, income, spending, their difference, and income sources per month, quiet months 0.
// Not ported from Swift.
import type { Int } from "../reports/columns";
import { roundedAverage } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { foldTrendActivity } from "../reports/trend";
import { monthRange, nextMonthStart, type SpendingRange } from "./spendingData";

export interface IncomeSource {
  readonly categoryId: string;
  readonly name: string;
  readonly amountMinor: Int;
}

export interface IncomeAndSpending {
  /** `YYYY-MM`, every month from the first to the last transaction month. */
  readonly months: readonly string[];
  /** Net income per month (credit minus debit on income categories), aligned with `months`. */
  readonly income: readonly Int[];
  /** Net spending per month (debit minus credit on expense categories), aligned with `months`. */
  readonly spending: readonly Int[];
  /** Income minus spending per month. */
  readonly net: readonly Int[];
  /** Non-zero income categories per month (`YYYY-MM`), largest first (then name). */
  readonly incomeSources: Readonly<Record<string, readonly IncomeSource[]>>;
  /** `incomeTotal` and `spendingTotal` over the whole range. */
  readonly incomeTotalMinor: Int;
  readonly spendingTotalMinor: Int;
  /** `incomeTotalMinor - spendingTotalMinor`. */
  readonly netTotalMinor: Int;
}

/** `null` when the currency has no transactions, or no income and no spending. */
export async function loadIncomeAndSpending(client: ReportClient, currency: string): Promise<IncomeAndSpending | null> {
  const bounds = await runReport(client, "transactionDateBounds", { currency });
  if (bounds === null) {
    return null;
  }
  const firstMonth = bounds.first.slice(0, 7);
  const lastMonth = bounds.last.slice(0, 7);
  const months = monthRange(firstMonth, lastMonth);
  const window = { startDate: `${firstMonth}-01`, endDateExclusive: nextMonthStart(lastMonth), currency };
  const [metadata, activity, incomeTotal, spendingTotal] = await Promise.all([
    runReport(client, "trendCategoryMetadata", { currency, throughDate: bounds.last }),
    runReport(client, "trendLedgerActivity", window),
    runReport(client, "incomeTotal", window),
    runReport(client, "spendingTotal", window),
  ]);

  const income = new Map<string, bigint>();
  const spending = new Map<string, bigint>();
  const byMonthCategory = new Map<string, Map<string, bigint>>();
  for (const net of foldTrendActivity(activity)) {
    if (net.ledgerAccountKind === "income_category") {
      income.set(net.month, (income.get(net.month) ?? 0n) + BigInt(net.netMinor));
      const cats = byMonthCategory.get(net.month) ?? new Map<string, bigint>();
      cats.set(net.categoryID, (cats.get(net.categoryID) ?? 0n) + BigInt(net.netMinor));
      byMonthCategory.set(net.month, cats);
    } else if (net.ledgerAccountKind === "expense_category") {
      spending.set(net.month, (spending.get(net.month) ?? 0n) + BigInt(net.netMinor));
    }
  }
  if (income.size === 0 && spending.size === 0) {
    return null;
  }

  const names = new Map(metadata.map((category) => [category.id, category.name]));
  const incomeSources: Record<string, readonly IncomeSource[]> = {};
  for (const [month, cats] of byMonthCategory) {
    const rows: IncomeSource[] = [];
    for (const [categoryId, amount] of cats) {
      if (amount === 0n) {
        continue;
      }
      rows.push({ categoryId, name: names.get(categoryId) ?? categoryId, amountMinor: toInt(amount) });
    }
    rows.sort((a, b) => {
      const diff = BigInt(b.amountMinor) - BigInt(a.amountMinor);

      return diff === 0n ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : diff > 0n ? 1 : -1;
    });
    if (rows.length > 0) {
      incomeSources[month] = rows;
    }
  }

  const incomeValues = months.map((month) => income.get(month) ?? 0n);
  const spendingValues = months.map((month) => spending.get(month) ?? 0n);

  return {
    months,
    income: incomeValues.map(toInt),
    spending: spendingValues.map(toInt),
    net: incomeValues.map((value, index) => toInt(value - (spendingValues[index] ?? 0n))),
    incomeSources,
    incomeTotalMinor: incomeTotal,
    spendingTotalMinor: spendingTotal,
    netTotalMinor: toInt(BigInt(incomeTotal) - BigInt(spendingTotal)),
  };
}

function toInt(value: bigint): Int {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

const rangeLength: Readonly<Record<SpendingRange, number>> = { "6m": 6, "12m": 12, "24m": 24 };

/** Last `range` months of `data` (ending at its latest month), with totals recomputed over that window. */
export function incomeSpendingWindow(data: IncomeAndSpending, range: SpendingRange): IncomeAndSpending {
  const from = Math.max(0, data.months.length - rangeLength[range]);
  const months = data.months.slice(from);
  const income = data.income.slice(from);
  const spending = data.spending.slice(from);
  const net = data.net.slice(from);
  const incomeTotal = income.reduce<bigint>((sum, value) => sum + BigInt(value), 0n);
  const spendingTotal = spending.reduce<bigint>((sum, value) => sum + BigInt(value), 0n);
  const incomeSources: Record<string, readonly IncomeSource[]> = {};
  for (const month of months) {
    const sources = data.incomeSources[month];
    if (sources !== undefined) {
      incomeSources[month] = sources;
    }
  }

  return {
    months,
    income,
    spending,
    net,
    incomeSources,
    incomeTotalMinor: toInt(incomeTotal),
    spendingTotalMinor: toInt(spendingTotal),
    netTotalMinor: toInt(incomeTotal - spendingTotal),
  };
}

export interface MonthNet {
  readonly month: string;
  readonly netMinor: bigint;
}

export interface IncomeSpendingFigures {
  readonly incomeMinor: bigint;
  readonly spendingMinor: bigint;
  readonly leftOverMinor: bigint;
  /** `leftOverMinor / incomeMinor` as a fraction when `incomeMinor > 0`, else null. */
  readonly leftOverShare: number | null;
  /** Average monthly spending over whole months only; null when there is none. */
  readonly averageSpendingMinor: bigint | null;
  /** Best and lowest whole month by left-over amount (earliest on a tie); null when there is none. */
  readonly best: MonthNet | null;
  readonly lowest: MonthNet | null;
  readonly wholeMonths: number;
  /** The window's month that is `today`'s, which is not whole yet; null when the window ends earlier. */
  readonly soFar: string | null;
}

/** The four figures of an income-and-spending window (Design details, Income and spending). */
export function incomeSpendingFigures(data: IncomeAndSpending, today: string): IncomeSpendingFigures {
  const incomeMinor = BigInt(data.incomeTotalMinor);
  const spendingMinor = BigInt(data.spendingTotalMinor);
  const leftOverMinor = incomeMinor - spendingMinor;
  const leftOverShare = incomeMinor > 0n ? Number((leftOverMinor * 10_000n) / incomeMinor) / 10_000 : null;
  const current = today.slice(0, 7);
  let best: MonthNet | null = null;
  let lowest: MonthNet | null = null;
  let wholeSpending = 0n;
  let wholeMonths = 0;
  data.months.forEach((month, index) => {
    if (month === current) {
      return;
    }
    wholeMonths += 1;
    wholeSpending += BigInt(data.spending[index] ?? 0);
    const netMinor = BigInt(data.net[index] ?? 0);
    if (best === null || netMinor > best.netMinor) {
      best = { month, netMinor };
    }
    if (lowest === null || netMinor < lowest.netMinor) {
      lowest = { month, netMinor };
    }
  });

  return {
    incomeMinor,
    spendingMinor,
    leftOverMinor,
    leftOverShare,
    averageSpendingMinor: wholeMonths === 0 ? null : BigInt(roundedAverage(wholeSpending, wholeMonths)),
    best,
    lowest,
    wholeMonths,
    soFar: data.months.includes(current) ? current : null,
  };
}

export type MonthTag = "best" | "lowest" | null;

export interface IncomeSpendingRow {
  readonly month: string;
  readonly incomeMinor: bigint;
  readonly spendingMinor: bigint;
  readonly leftOverMinor: bigint;
  /** `leftOverMinor / incomeMinor` when `incomeMinor > 0`, else null. */
  readonly leftOverShare: number | null;
  readonly tag: MonthTag;
  readonly soFar: boolean;
}

/** Month-by-month table rows (newest first), with best/lowest whole-month tags (R26). */
export function incomeSpendingRows(data: IncomeAndSpending, figures: IncomeSpendingFigures): readonly IncomeSpendingRow[] {
  const rows: IncomeSpendingRow[] = [];
  for (let index = data.months.length - 1; index >= 0; index--) {
    const month = data.months[index]!;
    const incomeMinor = BigInt(data.income[index] ?? 0);
    const spendingMinor = BigInt(data.spending[index] ?? 0);
    const leftOverMinor = BigInt(data.net[index] ?? 0);
    const leftOverShare = incomeMinor > 0n ? Number((leftOverMinor * 10_000n) / incomeMinor) / 10_000 : null;
    const tag: MonthTag =
      figures.best !== null && figures.best.month === month
        ? "best"
        : figures.lowest !== null && figures.lowest.month === month && figures.best?.month !== month
          ? "lowest"
          : null;
    rows.push({ month, incomeMinor, spendingMinor, leftOverMinor, leftOverShare, tag, soFar: month === figures.soFar });
  }

  return rows;
}
