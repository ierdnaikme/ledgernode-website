// Money and dates for display. Amounts stay integer minor units until here, and are never divided
// in floating point: an exact decimal string goes to Intl.NumberFormat.

// Ported from LedgerNode: Sources/LedgerNodeCore/Setup/LocalSetupFormatting.swift, minorUnit(for:)
// with zeroMinorUnitCurrencies and threeMinorUnitCurrencies. It is the authority, not Intl's CLDR
// digits (which differ, for example, for IQD).
export const zeroMinorUnitCurrencies: ReadonlySet<string> = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW",
  "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
]);
export const threeMinorUnitCurrencies: ReadonlySet<string> = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

export function minorUnitExponent(currency: string): number {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new Error(`invalid currency code: ${JSON.stringify(currency)}`);
  }
  if (zeroMinorUnitCurrencies.has(currency)) {
    return 0;
  }
  if (threeMinorUnitCurrencies.has(currency)) {
    return 3;
  }

  return currency === "CLF" ? 4 : 2;
}

/** An exact decimal string for an integer count of minor units, such as "-12.34". */
export function decimalString(amountMinor: number | bigint, exponent: number): string {
  if (typeof amountMinor === "number" && !Number.isSafeInteger(amountMinor)) {
    throw new Error(`amount must be a safe integer (pass a bigint beyond 2^53): ${String(amountMinor)}`);
  }
  const value = BigInt(amountMinor);
  const digits = (value < 0n ? -value : value).toString().padStart(exponent + 1, "0");
  const whole = digits.slice(0, digits.length - exponent);
  const fraction = digits.slice(digits.length - exponent);

  return `${value < 0n ? "-" : ""}${whole}${exponent > 0 ? `.${fraction}` : ""}`;
}

const moneyFormatters = new Map<string, Intl.NumberFormat>();

export function formatMoney(amountMinor: number | bigint, currency: string, locale: string): string {
  const exponent = minorUnitExponent(currency);
  const text = decimalString(amountMinor, exponent);
  const key = `${locale}|${currency}`;
  let formatter = moneyFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: exponent,
      maximumFractionDigits: exponent,
    });
    moneyFormatters.set(key, formatter);
  }

  // Intl.NumberFormat accepts a decimal string and formats it exactly (ES2023 Intl.NumberFormat v3).
  return formatter.format(text as unknown as number);
}

const countFormatters = new Map<string, Intl.NumberFormat>();

/** Formats a plain integer, such as a row count. */
export function formatCount(count: number | bigint, locale: string): string {
  if (typeof count === "number" && !Number.isSafeInteger(count)) {
    throw new Error(`count must be a safe integer: ${String(count)}`);
  }
  let formatter = countFormatters.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    countFormatters.set(locale, formatter);
  }

  return formatter.format(count);
}

const decimalFormatters = new Map<string, Intl.NumberFormat>();

/** Formats a measurement such as a duration, with a fixed number of fraction digits. */
export function formatDecimal(value: number, fractionDigits: number, locale: string): string {
  if (!Number.isFinite(value)) {
    throw new Error(`value must be finite: ${String(value)}`);
  }
  const key = `${locale}|${String(fractionDigits)}`;
  let formatter = decimalFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits });
    decimalFormatters.set(key, formatter);
  }

  return formatter.format(value);
}

const percentFormatters = new Map<string, Intl.NumberFormat>();

/** Formats a fraction (such as 0.18 -> "18%") as a whole percent in `locale`. */
export function formatPercent(fraction: number, locale: string): string {
  if (!Number.isFinite(fraction)) {
    throw new Error(`fraction must be finite: ${String(fraction)}`);
  }
  let formatter = percentFormatters.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
    percentFormatters.set(locale, formatter);
  }

  return formatter.format(fraction);
}

export type DateStyle = "short" | "medium" | "long";

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function utcFormatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let formatter = dateFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
    dateFormatters.set(key, formatter);
  }

  return formatter;
}

function utcDate(year: number, month: number, day: number, input: string): Date {
  const date = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC rolls 2026-02-30 over to March, so check the round trip.
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`invalid date: ${JSON.stringify(input)}`);
  }

  return date;
}

/** Formats a YYYY-MM-DD string without any local-timezone shift. */
export function formatDate(isoDate: string, locale: string, style: DateStyle = "medium"): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (match === null) {
    throw new Error(`invalid date: ${JSON.stringify(isoDate)}`);
  }
  const date = utcDate(Number(match[1]), Number(match[2]), Number(match[3]), isoDate);

  return utcFormatter(locale, { dateStyle: style }).format(date);
}

/** Formats a YYYY-MM string as month and year, for chart axes. */
export function formatMonth(isoMonth: string, locale: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(isoMonth);
  if (match === null) {
    throw new Error(`invalid month: ${JSON.stringify(isoMonth)}`);
  }
  const date = utcDate(Number(match[1]), Number(match[2]), 1, isoMonth);

  return utcFormatter(locale, { year: "numeric", month: "short" }).format(date);
}
