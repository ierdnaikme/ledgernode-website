import type { SqlValue } from "../db/protocol";
import { describe, expect, it } from "../test/runner";
import { ReportOverflowError, ReportParamError } from "./errors";
import { fixtureClient14WithReportingDates } from "./fixture";
import { payeeHistory, payeeSpending, roundedAverage, spendingRows } from "./payeeSpending";
import { runReport } from "./run";
import type { DeclaredQuery, QueryRows } from "./spec";
import { int64Max, int64Min } from "./trend";
import { yearOverYear } from "./yearOverYear";

function recordingQuery<Q extends string>(
  handler: (name: Q, params: readonly SqlValue[]) => QueryRows,
): { readonly calls: { readonly name: Q; readonly params: readonly SqlValue[] }[]; readonly query: DeclaredQuery<Q> } {
  const calls: { readonly name: Q; readonly params: readonly SqlValue[] }[] = [];

  return {
    calls,
    query: async (name, params) => {
      calls.push({ name, params });

      return handler(name, params);
    },
  };
}

async function expectError<E extends Error>(
  promise: Promise<unknown>,
  ctor: new (...args: never[]) => E,
): Promise<E> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught instanceof ctor).toBe(true);

  return caught as E;
}

describe("payeeSpending and yearOverYear row ordering (T3)", () => {
  it("orders equal payee amounts case-insensitively by name, then by ID", () => {
    const ordered = spendingRows([
      { payeeID: "id-3", name: "beta", isDeleted: false, netSpendingMinor: 500, transactionCount: 1 },
      { payeeID: "id-2", name: "Alpha", isDeleted: false, netSpendingMinor: 500, transactionCount: 1 },
      { payeeID: "id-1", name: "alpha", isDeleted: false, netSpendingMinor: 500, transactionCount: 1 },
      { payeeID: "id-4", name: "Zero", isDeleted: false, netSpendingMinor: 0, transactionCount: 1 },
      { payeeID: "id-5", name: "Refund", isDeleted: false, netSpendingMinor: -100, transactionCount: 1 },
      { payeeID: "id-6", name: "Biggest", isDeleted: false, netSpendingMinor: 900, transactionCount: 2 },
    ]);
    expect(ordered.map((r) => [r.payeeID, r.name, r.netSpendingMinor])).toEqual([
      ["id-6", "Biggest", 900],
      ["id-1", "alpha", 500],
      ["id-2", "Alpha", 500],
      ["id-3", "beta", 500],
    ]);
  });

  it("orders yearOverYear rows by |change| DESC, then thisPeriod DESC, then case-insensitive name, then ID", async () => {
    const fake = recordingQuery<"categoryActivity" | "firstRecord">((name) => {
      if (name === "firstRecord") {
        return { columns: ["min"], rows: [["2024-01-01"]] };
      }

      return {
        columns: [
          "id",
          "name",
          "system_role",
          "is_archived",
          "icon_name",
          "tint_name",
          "this_period_minor",
          "last_period_minor",
        ],
        rows: [
          ["cat-3", "dining", null, 0, null, null, 200, 100], // change +100, this 200
          ["cat-2", "Dining", null, 0, null, null, 200, 100], // change +100, this 200 (same name ignoring case, id-2 < id-3)
          ["cat-4", "Alpha", null, 0, null, null, 200, 100], // change +100, this 200 (Alpha < Dining)
          ["cat-5", "HigherThis", null, 0, null, null, 300, 200], // change +100, this 300
          ["cat-6", "NegativeChange", null, 0, null, null, 100, 200], // change -100 (|change|=100), this 100
          ["cat-1", "ZeroBoth", null, 0, null, null, 0, 0], // filtered out
        ],
      };
    });

    const snapshot = await yearOverYear.run(fake.query, { month: "2026-09", currency: "EUR", today: "2026-12-09" });
    expect(snapshot.rows.map((r) => r.categoryID)).toEqual(["cat-5", "cat-4", "cat-2", "cat-3", "cat-6"]);
  });
});

describe("roundedAverage half away from zero in BigInt (T4)", () => {
  it("rounds ±0.5 away from zero and keeps exact BigInt precision beyond 2^53", () => {
    expect(roundedAverage(1n, 2)).toBe(1);
    expect(roundedAverage(-1n, 2)).toBe(-1);
    expect(roundedAverage(3n, 2)).toBe(2);
    expect(roundedAverage(-3n, 2)).toBe(-2);
    expect(roundedAverage(5n, 4)).toBe(1);
    expect(roundedAverage(-5n, 4)).toBe(-1);
    expect(roundedAverage(0n, 12)).toBe(0);
    // Exact half beyond Number.MAX_SAFE_INTEGER (2^53 - 1): (2 * 2^55 + 1) / 2 = 2^55 + 1.
    const big = (1n << 56n) + 1n;
    expect(roundedAverage(big, 2)).toBe((1n << 55n) + 1n);
    expect(roundedAverage(-big, 2)).toBe(-((1n << 55n) + 1n));
  });
});

describe("64-bit overflow checks (T4)", () => {
  it("payeeHistory throws ReportOverflowError when the twelve-month sum overflows int64", async () => {
    const fake = recordingQuery<"monthlyActivity" | "firstRecord">((name) => {
      if (name === "firstRecord") {
        return { columns: ["min"], rows: [["2024-01-01"]] };
      }

      return {
        columns: ["month", "net_spending_minor", "transaction_count"],
        rows: [
          ["2026-08", int64Max, 1],
          ["2026-09", 1, 1],
        ],
      };
    });

    await expectError(
      payeeHistory.run(fake.query, { payeeID: "p1", currency: "EUR", endingMonth: "2026-09", today: "2026-12-09" }),
      ReportOverflowError,
    );
  });

  it("yearOverYear throws ReportOverflowError when thisPeriod - lastPeriod overflows int64", async () => {
    const fake = recordingQuery<"categoryActivity" | "firstRecord">((name) => {
      if (name === "firstRecord") {
        return { columns: ["min"], rows: [["2024-01-01"]] };
      }

      return {
        columns: [
          "id",
          "name",
          "system_role",
          "is_archived",
          "icon_name",
          "tint_name",
          "this_period_minor",
          "last_period_minor",
        ],
        rows: [["c1", "Huge", null, 0, null, null, int64Max, -1]],
      };
    });

    await expectError(
      yearOverYear.run(fake.query, { month: "2026-09", currency: "EUR", today: "2026-12-09" }),
      ReportOverflowError,
    );

    const negativeOverflow = recordingQuery<"categoryActivity" | "firstRecord">((name) => {
      if (name === "firstRecord") {
        return { columns: ["min"], rows: [["2024-01-01"]] };
      }

      return {
        columns: [
          "id",
          "name",
          "system_role",
          "is_archived",
          "icon_name",
          "tint_name",
          "this_period_minor",
          "last_period_minor",
        ],
        rows: [["c1", "HugeNegative", null, 0, null, null, int64Min, 1]],
      };
    });

    await expectError(
      yearOverYear.run(negativeOverflow.query, { month: "2026-09", currency: "EUR", today: "2026-12-09" }),
      ReportOverflowError,
    );
  });
});

describe("validation before querying", () => {
  it("invalid currency, month, today or window throws ReportParamError with zero queries", async () => {
    const ps = recordingQuery<"payeeActivity" | "withoutPayee" | "spendingTotal">(() => {
      throw new Error("should not query");
    });
    expect(
      (
        await expectError(
          payeeSpending.run(ps.query, { currency: "eur", startDate: "2026-09-01", endDateExclusive: "2026-10-01" }),
          ReportParamError,
        )
      ).code,
    ).toBe("invalidCurrency");
    expect(
      (
        await expectError(
          payeeSpending.run(ps.query, { currency: "EUR", startDate: "2026-10-01", endDateExclusive: "2026-09-01" }),
          ReportParamError,
        )
      ).code,
    ).toBe("invalidDateRange");
    expect(ps.calls.length).toBe(0);

    const ph = recordingQuery<"monthlyActivity" | "firstRecord">(() => {
      throw new Error("should not query");
    });
    expect(
      (
        await expectError(
          payeeHistory.run(ph.query, { payeeID: "p1", currency: "EU", endingMonth: "2026-09", today: "2026-12-09" }),
          ReportParamError,
        )
      ).code,
    ).toBe("invalidCurrency");
    expect(
      (
        await expectError(
          payeeHistory.run(ph.query, { payeeID: "p1", currency: "EUR", endingMonth: "2026-13", today: "2026-12-09" }),
          ReportParamError,
        )
      ).code,
    ).toBe("invalidMonth");
    expect(
      (
        await expectError(
          payeeHistory.run(ph.query, { payeeID: "p1", currency: "EUR", endingMonth: "2026-09", today: "2026-02-29" }),
          ReportParamError,
        )
      ).code,
    ).toBe("invalidToday");
    expect(
      (
        await expectError(
          payeeHistory.run(ph.query, { payeeID: "p1", currency: "EUR", endingMonth: "2027-01", today: "2026-12-09" }),
          ReportParamError,
        )
      ).code,
    ).toBe("futureMonth");
    expect(ph.calls.length).toBe(0);

    const yoy = recordingQuery<"categoryActivity" | "firstRecord">(() => {
      throw new Error("should not query");
    });
    expect(
      (await expectError(yearOverYear.run(yoy.query, { month: "2026-09", currency: "bad", today: "2026-12-09" }), ReportParamError))
        .code,
    ).toBe("invalidCurrency");
    expect(
      (await expectError(yearOverYear.run(yoy.query, { month: "0000-01", currency: "EUR", today: "2026-12-09" }), ReportParamError))
        .code,
    ).toBe("invalidMonth");
    expect(
      (await expectError(yearOverYear.run(yoy.query, { month: "2026-09", currency: "EUR", today: "bad" }), ReportParamError))
        .code,
    ).toBe("invalidToday");
    expect(
      (await expectError(yearOverYear.run(yoy.query, { month: "2026-12", currency: "EUR", today: "2026-11-30" }), ReportParamError))
        .code,
    ).toBe("futureMonth");
    expect(
      (await expectError(yearOverYear.run(yoy.query, { month: "0001-06", currency: "EUR", today: "0001-12-01" }), ReportParamError))
        .code,
    ).toBe("dateArithmeticOverflow");
    expect(yoy.calls.length).toBe(0);
  });
});

describe("yearOverYear reporting-date override (T2)", () => {
  it("moves a split expense's category amounts from this year's period to last year's period", async () => {
    // 2026-09-12 split (Supermarket Alfa): Groceries 770 + Household 340 = 1110.
    // Overriding its reporting date to 2025-09-15 moves both legs into last year's Sep 2025 period.
    const splitTxnId = "612EFDFE-1AA3-4C40-BDA5-5752B7B2364D";
    const client = await fixtureClient14WithReportingDates([
      { transaction_id: splitTxnId, reporting_date: "2025-09-15" },
    ]);

    const snapshot = await runReport(client, "yearOverYear", {
      month: "2026-09",
      currency: "EUR",
      today: "2026-12-09",
    });

    // Without override: Household was 340 vs 0 (+340), Groceries was 14536 vs 15886 (-1350), Total 112655 vs 113042 (-387).
    // With override: Household is 0 vs 340 (-340), Groceries is 13766 vs 16656 (-2890), Total 111545 vs 114152 (-2607).
    expect(snapshot.total).toEqual({ thisPeriodMinor: 111545, lastPeriodMinor: 114152, changeMinor: -2607 });
    const household = snapshot.rows.find((r) => r.name === "Household");
    const groceries = snapshot.rows.find((r) => r.name === "Groceries");
    expect(household?.thisPeriodMinor).toBe(0);
    expect(household?.lastPeriodMinor).toBe(340);
    expect(household?.changeMinor).toBe(-340);
    expect(groceries?.thisPeriodMinor).toBe(13766);
    expect(groceries?.lastPeriodMinor).toBe(16656);
    expect(groceries?.changeMinor).toBe(-2890);
    // Groceries (-2890) now has the largest |change| ahead of Rent (+2500).
    expect(snapshot.rows[0]?.name).toBe("Groceries");
  });
});
