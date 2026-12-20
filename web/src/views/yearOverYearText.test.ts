import type { YearOverYearSnapshot } from "../reports/yearOverYear";
import { describe, expect, it } from "../test/runner";
import { changeOf, changeText, noteTexts, percentText } from "./yearOverYearText";

function makeSnapshot(overrides: Partial<YearOverYearSnapshot> = {}): YearOverYearSnapshot {
  return {
    thisPeriod: { month: "2026-09", startDate: "2026-09-01", endDateExclusive: "2026-10-01", elapsedDays: 30 },
    lastPeriod: { month: "2025-09", startDate: "2025-09-01", endDateExclusive: "2025-10-01", elapsedDays: 30 },
    comparesSameDays: false,
    total: { thisPeriodMinor: 10000, lastPeriodMinor: 9000, changeMinor: 1000 },
    rows: [],
    firstRecordDate: "2024-09-02",
    isLastPeriodIncomplete: false,
    lastPeriodHasSpending: true,
    ...overrides,
  };
}

describe("changeOf and changeText", () => {
  it("classifies more, less, same and new", () => {
    expect(changeOf({ thisPeriodMinor: 14200, lastPeriodMinor: 10000, changeMinor: 4200 })).toEqual({
      kind: "more",
      minor: 4200,
    });
    expect(changeText({ thisPeriodMinor: 14200, lastPeriodMinor: 10000, changeMinor: 4200 }, "EUR", "en")).toBe(
      "€42.00 more",
    );

    expect(changeOf({ thisPeriodMinor: 8200, lastPeriodMinor: 10000, changeMinor: -1800 })).toEqual({
      kind: "less",
      minor: 1800,
    });
    expect(changeText({ thisPeriodMinor: 8200, lastPeriodMinor: 10000, changeMinor: -1800 }, "EUR", "en")).toBe(
      "€18.00 less",
    );

    expect(changeOf({ thisPeriodMinor: 5000, lastPeriodMinor: 5000, changeMinor: 0 })).toEqual({ kind: "same" });
    expect(changeText({ thisPeriodMinor: 5000, lastPeriodMinor: 5000, changeMinor: 0 }, "EUR", "en")).toBe("Same");

    expect(changeOf({ thisPeriodMinor: 340, lastPeriodMinor: 0, changeMinor: 340 })).toEqual({ kind: "new" });
    expect(changeText({ thisPeriodMinor: 340, lastPeriodMinor: 0, changeMinor: 340 }, "EUR", "en")).toBe("New");

    // Zero both periods is "Same", not "New".
    expect(changeOf({ thisPeriodMinor: 0, lastPeriodMinor: 0, changeMinor: 0 })).toEqual({ kind: "same" });
  });
});

describe("percentText", () => {
  it("formats positive and negative percentages with + and U+2212", () => {
    expect(percentText({ thisPeriodMinor: 11200, lastPeriodMinor: 10000, changeMinor: 1200 }, "en")).toBe("+12%");
    expect(percentText({ thisPeriodMinor: 9200, lastPeriodMinor: 10000, changeMinor: -800 }, "en")).toBe("\u22128%");
  });

  it("returns null when last year is zero or negative, when unchanged, or when it rounds to 0%", () => {
    expect(percentText({ thisPeriodMinor: 500, lastPeriodMinor: 0, changeMinor: 500 }, "en")).toBe(null);
    expect(percentText({ thisPeriodMinor: 500, lastPeriodMinor: -1000, changeMinor: 1500 }, "en")).toBe(null);
    expect(percentText({ thisPeriodMinor: 5000, lastPeriodMinor: 5000, changeMinor: 0 }, "en")).toBe(null);
    expect(percentText({ thisPeriodMinor: 10040, lastPeriodMinor: 10000, changeMinor: 40 }, "en")).toBe(null);
    expect(percentText({ thisPeriodMinor: 9960, lastPeriodMinor: 10000, changeMinor: -40 }, "en")).toBe(null);
    // 0.5% rounds away from zero to 1%.
    expect(percentText({ thisPeriodMinor: 10050, lastPeriodMinor: 10000, changeMinor: 50 }, "en")).toBe("+1%");
  });
});

describe("noteTexts", () => {
  it("shows Nothing was spent only when lastPeriodHasSpending is false", () => {
    const withSpending = noteTexts(makeSnapshot({ lastPeriodHasSpending: true }), "en");
    expect(withSpending.heading).toBe("Compared with Sep 2025");
    expect(withSpending.nothing).toBe(null);

    const emptyLastYear = noteTexts(
      makeSnapshot({
        lastPeriod: { month: "2024-08", startDate: "2024-08-01", endDateExclusive: "2024-09-01", elapsedDays: 31 },
        lastPeriodHasSpending: false,
        isLastPeriodIncomplete: true,
      }),
      "en",
    );
    expect(emptyLastYear.nothing).toBe("Nothing was spent in Aug 2024.");
    // Incomplete note is hidden when last year had no spending.
    expect(emptyLastYear.incomplete).toBe(null);
  });

  it("shows the incomplete note only together with spending", () => {
    const incomplete = noteTexts(
      makeSnapshot({
        lastPeriod: { month: "2024-09", startDate: "2024-09-01", endDateExclusive: "2024-10-01", elapsedDays: 30 },
        firstRecordDate: "2024-09-02",
        isLastPeriodIncomplete: true,
        lastPeriodHasSpending: true,
      }),
      "en",
    );
    expect(incomplete.incomplete).toBe("Your records start on Sep 2, 2024, so Sep 2024 is incomplete.");

    const complete = noteTexts(makeSnapshot({ isLastPeriodIncomplete: false, lastPeriodHasSpending: true }), "en");
    expect(complete.incomplete).toBe(null);
  });

  it("shows Days 1 to n only in the current month, including alongside Nothing was spent", () => {
    const past = noteTexts(makeSnapshot({ comparesSameDays: false }), "en");
    expect(past.sameDays).toBe(null);

    const current = noteTexts(
      makeSnapshot({
        thisPeriod: { month: "2026-10", startDate: "2026-10-01", endDateExclusive: "2026-10-16", elapsedDays: 15 },
        lastPeriod: { month: "2025-10", startDate: "2025-10-01", endDateExclusive: "2025-10-16", elapsedDays: 15 },
        comparesSameDays: true,
        lastPeriodHasSpending: false,
      }),
      "en",
    );
    expect(current.sameDays).toBe("Days 1 to 15 of both months");
    expect(current.nothing).toBe("Nothing was spent in Oct 2025.");
  });
});
