// Parameter validation ported from ledgernode Parser/ParseResult.swift, `ParserValueValidation`.
import { ReportParamError } from "./errors";

/** Swift `isCurrencyCode`: exactly three characters, each A-Z. */
export function isCurrencyCode(value: string): boolean {
  return /^[A-Z]{3}$/.test(value);
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Swift `isLocalDate`: `YYYY-MM-DD` with ASCII digits that is a real Gregorian date. Year 0000 is
 * rejected: Foundation's Gregorian calendar resolves it to year 1 BC, which fails the round trip.
 */
export function isLocalDate(value: string): boolean {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const monthDays = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return day <= (monthDays[month - 1] ?? 0);
}

/** Swift guard: both dates valid and `start < end` (plain string comparison). */
export function assertDateRange(startDate: string, endDate: string): void {
  if (!isLocalDate(startDate) || !isLocalDate(endDate) || !(startDate < endDate)) {
    throw new ReportParamError("invalidDateRange", `invalid date range: ${startDate} to ${endDate}`);
  }
}

export function assertCurrencyCode(currency: string): void {
  if (!isCurrencyCode(currency)) {
    throw new ReportParamError("invalidCurrency", `invalid currency code: ${currency}`);
  }
}
