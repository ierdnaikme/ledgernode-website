import { describe, expect, it } from "../test/runner";
import { averageFootnote, effectiveTodayForMonth, showAverageRow, yearToDateTitle } from "./payeeDetailText";

function fakeMonths(counted: number) {
  return Array.from({ length: 12 }, (_, i) => ({
    month: `2026-${String((i % 12) + 1).padStart(2, "0")}`,
    netSpendingMinor: 0,
    transactionCount: 0,
    isCounted: i >= 12 - counted,
  }));
}

describe("effectiveTodayForMonth (YD5)", () => {
  it("keeps today when the month is in the past or is today's month", () => {
    expect(effectiveTodayForMonth("2026-09", "2026-12-09")).toBe("2026-12-09");
    expect(effectiveTodayForMonth("2026-12", "2026-12-09")).toBe("2026-12-09");
  });

  it("returns the month's last day when the month is after today's month", () => {
    expect(effectiveTodayForMonth("2027-01", "2026-12-09")).toBe("2027-01-31");
    expect(effectiveTodayForMonth("2027-02", "2026-12-09")).toBe("2027-02-28");
    expect(effectiveTodayForMonth("2028-02", "2026-12-09")).toBe("2028-02-29");
    expect(effectiveTodayForMonth("2027-04", "2026-12-09")).toBe("2027-04-30");
  });
});

describe("payeeDetailText", () => {
  it("formats the year-to-date title from the ending month's year", () => {
    expect(yearToDateTitle("2026-09")).toBe("2026 so far");
    expect(yearToDateTitle("2025-03")).toBe("2025 so far");
  });

  it("shows the average row iff averagePerMonthMinor is non-null", () => {
    expect(showAverageRow({ averagePerMonthMinor: 0 })).toBe(true);
    expect(showAverageRow({ averagePerMonthMinor: 7670 })).toBe(true);
    expect(showAverageRow({ averagePerMonthMinor: -100 })).toBe(true);
    expect(showAverageRow({ averagePerMonthMinor: null })).toBe(false);
  });

  it("shows averageFootnote only when an average exists and fewer than 12 months count", () => {
    expect(averageFootnote({ averagePerMonthMinor: null, months: fakeMonths(0) }, "en")).toBe(null);
    expect(averageFootnote({ averagePerMonthMinor: 7670, months: fakeMonths(12) }, "en")).toBe(null);
    expect(averageFootnote({ averagePerMonthMinor: 500, months: fakeMonths(1) }, "en")).toBe(
      "Average over 1 month with records.",
    );
    expect(averageFootnote({ averagePerMonthMinor: 7774, months: fakeMonths(7) }, "en")).toBe(
      "Average over 7 months with records.",
    );
  });
});
