// Pure calendar month and window helpers ported from ledgernode:
// - Sources/LedgerNodeCore/Reports/ReportingPeriod.swift (`ReportingMonth`, `ReportingPeriod`)
// - Sources/LedgerNodeCore/Reports/PayeeSpendingPeriod.swift (`PayeeSpendingPeriod.twelveMonths`)
// - Sources/LedgerNodeCore/Reports/ReportsYearOverYearReadService.swift (`lastPeriod`)
//
// All date arithmetic works on integer year/month/day parts (T5), never `new Date(text)`.
import { ReportParamError } from "./errors";
import { isLocalDate } from "./validate";

export interface ReportingMonth {
  /** `YYYY-MM`, year 0001 to 9999, month 01 to 12. */
  readonly identifier: string;
  readonly year: number;
  readonly month: number;
}

export interface ReportingDateWindow {
  /** `YYYY-MM`. */
  readonly month: string;
  /** `YYYY-MM-DD`, inclusive. */
  readonly startDate: string;
  /** `YYYY-MM-DD`, exclusive. */
  readonly endDateExclusive: string;
  readonly elapsedDays: number;
}

export interface ReportingPeriod {
  readonly month: ReportingMonth;
  readonly startDate: string;
  readonly endDateExclusive: string;
  readonly elapsedDays: number;
  readonly daysInMonth: number;
  readonly isCurrentMonth: boolean;
}

export interface TwelveMonthRange {
  readonly endingMonth: ReportingMonth;
  readonly firstMonth: ReportingMonth;
  readonly startDate: string;
  readonly endDateExclusive: string;
  readonly endsInCurrentMonth: boolean;
}

const maxMonthIndex = (9999 - 1) * 12 + 11;

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInCalendarMonth(year: number, month: number): number {
  const table = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return table[month - 1] ?? 0;
}

/**
 * Adds `days` to `(year, month, day)` in the proleptic Gregorian calendar, rejecting results
 * outside years 0001 to 9999 with `dateArithmeticOverflow`. Uses `setUTCFullYear` rather than
 * `Date.UTC` so years 1–99 are not shifted to 1901–1999.
 */
function addDaysToParts(year: number, month: number, day: number, days: number): string {
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day + days);
  const nextYear = utc.getUTCFullYear();
  const nextMonth = utc.getUTCMonth() + 1;
  const nextDay = utc.getUTCDate();
  if (nextYear < 1 || nextYear > 9999) {
    throw new ReportParamError(
      "dateArithmeticOverflow",
      `date arithmetic overflow adding ${String(days)} days to ${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`,
    );
  }

  return `${pad(nextYear, 4)}-${pad(nextMonth, 2)}-${pad(nextDay, 2)}`;
}

/**
 * Swift `ReportingMonth.init(_:)`: `YYYY-MM`, year 1 to 9999, month 1 to 12 (T6).
 * Throws `ReportParamError` code `invalidMonth` otherwise.
 */
export function parseMonth(identifier: string): ReportingMonth {
  const match = /^([0-9]{4})-([0-9]{2})$/.exec(identifier);
  if (match === null) {
    throw new ReportParamError("invalidMonth", `invalid month: ${identifier}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 1 || year > 9999 || month < 1 || month > 12) {
    throw new ReportParamError("invalidMonth", `invalid month: ${identifier}`);
  }

  return { identifier, year, month };
}

/**
 * Swift `ReportingMonth.adding(months:)`: shifts a month by `delta`, throwing
 * `dateArithmeticOverflow` before `0001-01` or past `9999-12`.
 */
export function addMonths(month: ReportingMonth, delta: number): ReportingMonth {
  if (!Number.isSafeInteger(delta)) {
    throw new ReportParamError("dateArithmeticOverflow", `month delta out of range: ${String(delta)}`);
  }
  const sourceIndex = (month.year - 1) * 12 + (month.month - 1);
  const targetIndex = sourceIndex + delta;
  if (targetIndex < 0 || targetIndex > maxMonthIndex) {
    throw new ReportParamError(
      "dateArithmeticOverflow",
      `month arithmetic overflow: ${month.identifier} + ${String(delta)}`,
    );
  }
  const targetYear = Math.floor(targetIndex / 12) + 1;
  const targetMonth = (targetIndex % 12) + 1;

  return {
    identifier: `${pad(targetYear, 4)}-${pad(targetMonth, 2)}`,
    year: targetYear,
    month: targetMonth,
  };
}

/**
 * Swift `ReportingPeriod.init(month:today:timeZone:)`: resolves a month against `today`.
 * Past months cover the full calendar month; the current month stops the day after `today`;
 * a month after `today`'s month throws `futureMonth`.
 */
export function reportingPeriod(monthIdentifier: string, today: string): ReportingPeriod {
  const month = parseMonth(monthIdentifier);
  if (!isLocalDate(today)) {
    throw new ReportParamError("invalidToday", `invalid today date: ${today}`);
  }
  const todayYear = Number(today.slice(0, 4));
  const todayMonthNum = Number(today.slice(5, 7));
  const todayDay = Number(today.slice(8, 10));
  const todayMonth = parseMonth(`${pad(todayYear, 4)}-${pad(todayMonthNum, 2)}`);

  if (month.identifier > todayMonth.identifier) {
    throw new ReportParamError("futureMonth", `month ${monthIdentifier} is after today ${today}`);
  }

  const startDate = `${month.identifier}-01`;
  const daysInMonth = daysInCalendarMonth(month.year, month.month);
  const isCurrentMonth = month.identifier === todayMonth.identifier;
  const endDateExclusive = isCurrentMonth
    ? addDaysToParts(todayYear, todayMonthNum, todayDay, 1)
    : `${addMonths(month, 1).identifier}-01`;
  const elapsedDays = isCurrentMonth ? todayDay : daysInMonth;

  return {
    month,
    startDate,
    endDateExclusive,
    elapsedDays,
    daysInMonth,
    isCurrentMonth,
  };
}

/**
 * Swift `PayeeSpendingPeriod.twelveMonths(endingMonth).dateRange(today:timeZone:)`:
 * the 12 calendar months ending with `endingMonth`, stopping at `today` when `endingMonth` is the
 * current month.
 */
export function twelveMonthRange(endingMonth: string, today: string): TwelveMonthRange {
  const period = reportingPeriod(endingMonth, today);
  const firstMonth = addMonths(period.month, -11);

  return {
    endingMonth: period.month,
    firstMonth,
    startDate: `${firstMonth.identifier}-01`,
    endDateExclusive: period.endDateExclusive,
    endsInCurrentMonth: period.isCurrentMonth,
  };
}

/**
 * Swift `ReportsYearOverYearReadService.lastPeriod(of:)`: the same calendar month a year earlier.
 * For a past month it is the whole month; for the current month it covers days 1 to `elapsedDays`,
 * clamped to last year's month length.
 */
export function lastYearWindow(period: ReportingPeriod): ReportingDateWindow {
  const lastMonth = addMonths(period.month, -12);
  const startDate = `${lastMonth.identifier}-01`;
  const lastMonthDays = daysInCalendarMonth(lastMonth.year, lastMonth.month);
  const elapsedDays = period.isCurrentMonth ? Math.min(period.elapsedDays, lastMonthDays) : lastMonthDays;
  const endDateExclusive = addDaysToParts(lastMonth.year, lastMonth.month, 1, elapsedDays);

  return {
    month: lastMonth.identifier,
    startDate,
    endDateExclusive,
    elapsedDays,
  };
}
