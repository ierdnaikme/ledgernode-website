import { describe, expect, it } from "../test/runner";
import { ReportParamError } from "./errors";
import { addMonths, lastYearWindow, parseMonth, reportingPeriod, twelveMonthRange } from "./reportingMonth";

function expectParamError(fn: () => unknown, code: ReportParamError["code"]): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught instanceof ReportParamError).toBe(true);
  expect((caught as ReportParamError).code).toBe(code);
}

describe("parseMonth and addMonths", () => {
  it("parses valid YYYY-MM months across 0001-01 to 9999-12", () => {
    expect(parseMonth("2026-09")).toEqual({ identifier: "2026-09", year: 2026, month: 9 });
    expect(parseMonth("0001-01")).toEqual({ identifier: "0001-01", year: 1, month: 1 });
    expect(parseMonth("9999-12")).toEqual({ identifier: "9999-12", year: 9999, month: 12 });
  });

  it("rejects malformed or out-of-range months with invalidMonth", () => {
    for (const bad of ["", "2026-00", "2026-13", "0000-01", "2026-9", "+2026-01", "2026-09-01", "abcd-01"]) {
      expectParamError(() => parseMonth(bad), "invalidMonth");
    }
  });

  it("January minus one month gives December of the year before", () => {
    expect(addMonths(parseMonth("2026-01"), -1)).toEqual({ identifier: "2025-12", year: 2025, month: 12 });
    expect(addMonths(parseMonth("2025-12"), 1)).toEqual({ identifier: "2026-01", year: 2026, month: 1 });
  });

  it("0001-01 minus one month and 9999-12 plus one month throw dateArithmeticOverflow", () => {
    expectParamError(() => addMonths(parseMonth("0001-01"), -1), "dateArithmeticOverflow");
    expectParamError(() => addMonths(parseMonth("9999-12"), 1), "dateArithmeticOverflow");
  });
});

describe("reportingPeriod", () => {
  it("a past month ends at the next month's start", () => {
    expect(reportingPeriod("2026-09", "2026-12-09")).toEqual({
      month: { identifier: "2026-09", year: 2026, month: 9 },
      startDate: "2026-09-01",
      endDateExclusive: "2026-10-01",
      elapsedDays: 30,
      daysInMonth: 30,
      isCurrentMonth: false,
    });
  });

  it("the current month ends tomorrow, and elapsedDays is today's day", () => {
    expect(reportingPeriod("2026-10", "2026-10-15")).toEqual({
      month: { identifier: "2026-10", year: 2026, month: 10 },
      startDate: "2026-10-01",
      endDateExclusive: "2026-10-16",
      elapsedDays: 15,
      daysInMonth: 31,
      isCurrentMonth: true,
    });
  });

  it("31 December rolls over to the next year", () => {
    expect(reportingPeriod("2025-12", "2025-12-31")).toEqual({
      month: { identifier: "2025-12", year: 2025, month: 12 },
      startDate: "2025-12-01",
      endDateExclusive: "2026-01-01",
      elapsedDays: 31,
      daysInMonth: 31,
      isCurrentMonth: true,
    });
    expect(reportingPeriod("2025-12", "2026-02-01")).toEqual({
      month: { identifier: "2025-12", year: 2025, month: 12 },
      startDate: "2025-12-01",
      endDateExclusive: "2026-01-01",
      elapsedDays: 31,
      daysInMonth: 31,
      isCurrentMonth: false,
    });
  });

  it("a future month throws futureMonth", () => {
    expectParamError(() => reportingPeriod("2026-11", "2026-10-31"), "futureMonth");
  });

  it("an invalid today throws invalidToday, and 9999-12-31 overflows", () => {
    expectParamError(() => reportingPeriod("2026-09", "2026-02-29"), "invalidToday");
    expectParamError(() => reportingPeriod("2026-09", "not-a-date"), "invalidToday");
    expectParamError(() => reportingPeriod("9999-12", "9999-12-31"), "dateArithmeticOverflow");
  });

  it("handles year 0001 without the JS Date.UTC 1900 shift", () => {
    expect(reportingPeriod("0001-01", "0001-01-15")).toEqual({
      month: { identifier: "0001-01", year: 1, month: 1 },
      startDate: "0001-01-01",
      endDateExclusive: "0001-01-16",
      elapsedDays: 15,
      daysInMonth: 31,
      isCurrentMonth: true,
    });
  });
});

describe("lastYearWindow", () => {
  it("29 February 2028 against 2027 is clamped to 28 days", () => {
    const period = reportingPeriod("2028-02", "2028-02-29");
    expect(period.elapsedDays).toBe(29);
    expect(period.endDateExclusive).toBe("2028-03-01");
    expect(lastYearWindow(period)).toEqual({
      month: "2027-02",
      startDate: "2027-02-01",
      endDateExclusive: "2027-03-01",
      elapsedDays: 28,
    });
  });

  it("31 March against a 31-day March is not clamped", () => {
    const period = reportingPeriod("2026-03", "2026-03-31");
    expect(lastYearWindow(period)).toEqual({
      month: "2025-03",
      startDate: "2025-03-01",
      endDateExclusive: "2025-04-01",
      elapsedDays: 31,
    });
  });

  it("a past February in a non-leap year compares the full leap February a year earlier", () => {
    const period = reportingPeriod("2025-02", "2026-12-09");
    expect(lastYearWindow(period)).toEqual({
      month: "2024-02",
      startDate: "2024-02-01",
      endDateExclusive: "2024-03-01",
      elapsedDays: 29,
    });
  });

  it("throws dateArithmeticOverflow for year 0001", () => {
    const period = reportingPeriod("0001-06", "0001-12-01");
    expectParamError(() => lastYearWindow(period), "dateArithmeticOverflow");
  });
});

describe("twelveMonthRange", () => {
  it("twelve months ending in February start in March", () => {
    expect(twelveMonthRange("2026-02", "2026-12-09")).toEqual({
      endingMonth: { identifier: "2026-02", year: 2026, month: 2 },
      firstMonth: { identifier: "2025-03", year: 2025, month: 3 },
      startDate: "2025-03-01",
      endDateExclusive: "2026-03-01",
      endsInCurrentMonth: false,
    });
  });

  it("stops the day after today when ending in the current month", () => {
    expect(twelveMonthRange("2026-10", "2026-10-15")).toEqual({
      endingMonth: { identifier: "2026-10", year: 2026, month: 10 },
      firstMonth: { identifier: "2025-11", year: 2025, month: 11 },
      startDate: "2025-11-01",
      endDateExclusive: "2026-10-16",
      endsInCurrentMonth: true,
    });
  });

  it("throws dateArithmeticOverflow when the window would start before 0001-01", () => {
    expectParamError(() => twelveMonthRange("0001-06", "0001-12-01"), "dateArithmeticOverflow");
  });
});
