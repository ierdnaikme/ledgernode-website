// Pure wording helpers for Year over year on Categories (YD8, YD9).
// Ported from ledgernode:
// - ios/LedgerNode/LedgerNode/Reports/ReportsYearOverYearPresentation.swift (`change`, `changeText`, `percentText`)
// - ios/LedgerNode/LedgerNode/Reports/ReportsYearOverYearViewModel.swift (`visibleRowLimit`, note rules)
import { formatCount, formatDate, formatMoney, formatMonth, formatPercent } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { Int } from "../reports/columns";
import { int64Max, int64Min, toInt } from "../reports/trend";
import type { YearOverYearAmounts, YearOverYearSnapshot } from "../reports/yearOverYear";

export const visibleRowLimit = 5;

export type YearOverYearChange =
  | { readonly kind: "new" }
  | { readonly kind: "same" }
  | { readonly kind: "more"; readonly minor: Int }
  | { readonly kind: "less"; readonly minor: Int };

export function changeOf(amounts: YearOverYearAmounts): YearOverYearChange {
  const last = BigInt(amounts.lastPeriodMinor);
  const current = BigInt(amounts.thisPeriodMinor);
  if (last === 0n && current !== 0n) {
    return { kind: "new" };
  }
  const change = BigInt(amounts.changeMinor);
  if (change === 0n) {
    return { kind: "same" };
  }
  const magnitude = change === int64Min ? int64Max : change < 0n ? -change : change;

  return change > 0n ? { kind: "more", minor: toInt(magnitude) } : { kind: "less", minor: toInt(magnitude) };
}

/** "€42 more", "€18 less", "Same", "New". */
export function changeText(amounts: YearOverYearAmounts, currency: string, locale: string): string {
  const change = changeOf(amounts);
  switch (change.kind) {
    case "new":
      return t("yoy.new");
    case "same":
      return t("yoy.same");
    case "more":
      return t("yoy.more", { amount: formatMoney(change.minor, currency, locale) });
    case "less":
      return t("yoy.less", { amount: formatMoney(change.minor, currency, locale) });
  }
}

/**
 * "+12%" or "−8%" (real minus sign U+2212). Null when last year is zero or negative, when nothing
 * changed, or when the change rounds to 0%.
 */
export function percentText(amounts: YearOverYearAmounts, locale: string): string | null {
  if (BigInt(amounts.lastPeriodMinor) <= 0n || BigInt(amounts.changeMinor) === 0n) {
    return null;
  }
  const fraction = Number(amounts.changeMinor) / Number(amounts.lastPeriodMinor);
  const percent = Math.round(Math.abs(fraction) * 100);
  if (percent < 1) {
    return null;
  }
  const formatted = formatPercent(percent / 100, locale);

  return `${fraction > 0 ? "+" : "\u2212"}${formatted}`;
}

export interface YearOverYearNotes {
  readonly heading: string;
  readonly sameDays: string | null;
  readonly nothing: string | null;
  readonly incomplete: string | null;
}

/** Title, current-month same-days note, empty-last-year note, and incomplete-history note. */
export function noteTexts(snapshot: YearOverYearSnapshot, locale: string): YearOverYearNotes {
  const lastMonth = formatMonth(snapshot.lastPeriod.month, locale);

  return {
    heading: t("yoy.heading", { month: lastMonth }),
    sameDays: snapshot.comparesSameDays
      ? t("yoy.sameDays", { day: formatCount(snapshot.thisPeriod.elapsedDays, locale) })
      : null,
    nothing: snapshot.lastPeriodHasSpending ? null : t("yoy.nothing", { month: lastMonth }),
    incomplete:
      snapshot.lastPeriodHasSpending && snapshot.isLastPeriodIncomplete && snapshot.firstRecordDate !== null
        ? t("yoy.incomplete", { date: formatDate(snapshot.firstRecordDate, locale), month: lastMonth })
        : null,
  };
}
