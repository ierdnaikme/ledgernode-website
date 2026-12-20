// Pure wording and today-guard helpers for the Payee detail (YD5, YD7, YD9).
// Ported from ledgernode ios/LedgerNode/LedgerNode/Reports/PayeeSpendingDetailViewModel.swift.
import { formatCount } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { PayeeHistory } from "../reports/payeeSpending";

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  const table = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return table[month - 1] ?? 31;
}

/**
 * Website YD5 guard: when `month` (`YYYY-MM`) is after `today`'s month, pass `month`'s last day as
 * `today` so a month that exists only because of future-dated rows reads as a whole month rather
 * than throwing `futureMonth`.
 */
export function effectiveTodayForMonth(month: string, today: string): string {
  if (month > today.slice(0, 7)) {
    const year = Number(month.slice(0, 4));
    const m = Number(month.slice(5, 7));

    return `${month}-${String(daysInMonth(year, m)).padStart(2, "0")}`;
  }

  return today;
}

/** "{year} so far" (Swift `PayeeSpendingDetailViewModel.yearToDateTitle`). */
export function yearToDateTitle(endingMonth: string): string {
  return t("payeeDetail.yearToDate", { year: endingMonth.slice(0, 4) });
}

/** Whether the "Average per month" figure row shows (hidden when no month counts). */
export function showAverageRow(history: Pick<PayeeHistory, "averagePerMonthMinor">): boolean {
  return history.averagePerMonthMinor !== null;
}

/**
 * Shown under the average only when an average exists and fewer than twelve months count
 * (Swift `PayeeSpendingDetailViewModel.averageFootnote`).
 */
export function averageFootnote(
  history: Pick<PayeeHistory, "averagePerMonthMinor" | "months">,
  locale: string,
): string | null {
  if (history.averagePerMonthMinor === null) {
    return null;
  }
  const counted = history.months.filter((m) => m.isCounted).length;
  if (counted <= 0 || counted >= 12) {
    return null;
  }

  return counted === 1
    ? t("payeeDetail.averageNote.one")
    : t("payeeDetail.averageNote.other", { count: formatCount(counted, locale) });
}
