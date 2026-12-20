// The period the period-based views (categories, and later income flow) show. App-level state like
// the currency, but remembered together with the currency it was chosen for: a different currency
// has different months, so the default applies again. Relative presets count from the latest
// transaction month, not the wall clock, so what a backup shows does not depend on today's date.
import { signal } from "@preact/signals";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { language } from "../i18n/current";
import { formatMonth } from "../i18n/format";
import { t } from "../i18n/i18n";
import { nextMonthStart } from "./spendingData";

export const periodChoice = signal<{ readonly currency: string; readonly key: string } | null>(null);

export interface PeriodChoices {
  /** Months with transactions, `YYYY-MM`, newest first. */
  readonly months: readonly string[];
  /** The key used until the user picks one: the latest full month with data. */
  readonly defaultKey: string;
}

export interface Period {
  readonly key: string;
  readonly startDate: string;
  readonly endDateExclusive: string;
  /** First and last month covered, `YYYY-MM`. */
  readonly fromMonth: string;
  readonly toMonth: string;
}

export const last12Key = "last12";
export const yearToDateKey = "ytd";
export const monthKey = (month: string): string => `month:${month}`;

function daysInMonth(month: string): number {
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
}

/** The month `count` months before `month` (both `YYYY-MM`). */
function monthsBefore(month: string, count: number): string {
  const index = Number(month.slice(0, 4)) * 12 + (Number(month.slice(5, 7)) - 1) - count;

  return `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** `null` when the currency has no transactions. */
export async function loadPeriodChoices(client: ReportClient, currency: string): Promise<PeriodChoices | null> {
  const [months, bounds] = await Promise.all([
    runReport(client, "transactionMonths", { currency }),
    runReport(client, "transactionDateBounds", { currency }),
  ]);
  const latest = months[0];
  if (latest === undefined || bounds === null) {
    return null;
  }
  // The latest month is "full" when its last transaction is on the month's last day; otherwise it
  // is taken to be in progress and the month before it with data is the default.
  const lastIsFull = Number(bounds.last.slice(8, 10)) >= daysInMonth(latest);
  const fallback = lastIsFull ? latest : (months[1] ?? latest);

  return { months, defaultKey: monthKey(fallback) };
}

/** The key chosen for this currency, or the default when none was or it no longer exists. */
export function activeKey(choices: PeriodChoices, currency: string): string {
  const chosen = periodChoice.value;
  if (chosen === null || chosen.currency !== currency) {
    return choices.defaultKey;
  }
  const known = chosen.key === last12Key || chosen.key === yearToDateKey || choices.months.some((m) => monthKey(m) === chosen.key);

  return known ? chosen.key : choices.defaultKey;
}

/** The date window of a key. Presets end with the latest month with data. */
export function resolvePeriod(choices: PeriodChoices, key: string): Period {
  const latest = choices.months[0] ?? "";
  let fromMonth = latest;
  if (key === last12Key) {
    fromMonth = monthsBefore(latest, 11);
  } else if (key === yearToDateKey) {
    fromMonth = `${latest.slice(0, 4)}-01`;
  }
  const toMonth = key.startsWith("month:") ? key.slice(6) : latest;
  if (key.startsWith("month:")) {
    fromMonth = toMonth;
  }

  return { key, startDate: `${fromMonth}-01`, endDateExclusive: nextMonthStart(toMonth), fromMonth, toMonth };
}

/** "Sep 2026" for one month, "Nov 2025 to Oct 2026" for a range. */
export function periodLabel(period: Period): string {
  return period.fromMonth === period.toMonth
    ? formatMonth(period.toMonth, language)
    : t("period.range", { from: formatMonth(period.fromMonth, language), to: formatMonth(period.toMonth, language) });
}
