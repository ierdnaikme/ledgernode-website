// Chart values stay integer minor units. ECharts needs JavaScript numbers, so a bigint is
// converted here, and only inside the exactly representable range.
import { formatMoney, minorUnitExponent } from "../i18n/format";
import type { Int } from "../reports/columns";

/** The minor-unit integer as a number for a chart series. Throws beyond +/-2^53 rather than round. */
export function chartNumber(value: Int): number {
  if (typeof value === "number") {
    return value;
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError(`amount ${String(value)} is too large to plot exactly`);
  }

  return Number(value);
}

/** Axis ticks may be fractional; money formatting wants integer minor units. Display only. */
export function tickMinor(value: number): number {
  return Math.round(value);
}

const wholeFormatters = new Map<string, Intl.NumberFormat>();

/** Compact axis-tick money label: omits trailing ".00" on whole currency units ("€30,000", "€500"). */
export function formatAxisMoney(value: number, currency: string, locale: string): string {
  const minor = tickMinor(value);
  const exp = minorUnitExponent(currency);
  const unit = 10 ** exp;
  if (exp > 0 && minor % unit === 0) {
    const key = `${locale}|${currency}`;
    let formatter = wholeFormatters.get(key);
    if (formatter === undefined) {
      formatter = new Intl.NumberFormat(locale, { style: "currency", currency, maximumFractionDigits: 0 });
      wholeFormatters.set(key, formatter);
    }

    return formatter.format(minor / unit);
  }

  return formatMoney(minor, currency, locale);
}

const compactFormatters = new Map<string, Intl.NumberFormat>();

/** A short money label above a bar ("€1.9k", "€840"), for amounts the bar already shows exactly. */
export function formatCompactMoney(minor: number, currency: string, locale: string): string {
  const key = `${locale}|${currency}`;
  let formatter = compactFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, { style: "currency", currency, notation: "compact", maximumFractionDigits: 1 });
    compactFormatters.set(key, formatter);
  }

  return formatter.format(minor / 10 ** minorUnitExponent(currency));
}

const roundFormatters = new Map<string, Intl.NumberFormat>();

/** A money label rounded to whole currency units ("€137"), for a value shown exactly elsewhere. */
export function formatWholeMoney(minor: number, currency: string, locale: string): string {
  const key = `${locale}|${currency}`;
  let formatter = roundFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, { style: "currency", currency, maximumFractionDigits: 0 });
    roundFormatters.set(key, formatter);
  }

  return formatter.format(minor / 10 ** minorUnitExponent(currency));
}
