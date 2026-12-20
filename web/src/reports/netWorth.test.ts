import type { SqlValue } from "../db/protocol";
import { describe, expect, it } from "../test/runner";
import { ReportOverflowError } from "./errors";
import { runReport } from "./run";
import { isCurrencyCode, isLocalDate } from "./validate";

type Rows = SqlValue[][];

/** Answers the starting-balance query with `start` and the daily-changes query with `daily`. */
function fakeHistoryClient(start: SqlValue, daily: Rows) {
  let calls = 0;

  return {
    get calls() {
      return calls;
    },
    async query(sql: string) {
      calls++;
      if (sql.includes("GROUP BY transactions.transaction_date")) {
        return { columns: ["local_date", "change_minor"], rows: daily };
      }

      return { columns: ["coalesce"], rows: [[start]] };
    },
  };
}

const range = { currency: "EUR", startDate: "2025-01-01", endDate: "2025-02-01", includeArchived: false };
const int64Max = 2n ** 63n - 1n;

describe("net worth history overflow", () => {
  it("accepts a running balance of exactly 2^63-1 and returns it as a bigint", async () => {
    const client = fakeHistoryClient(int64Max - 2n, [
      ["2025-01-05", 1],
      ["2025-01-06", 1n],
    ]);
    const points = await runReport(client, "netWorthHistory", range);
    expect(points).toEqual([
      { localDate: "2025-01-01", balanceMinor: int64Max - 2n },
      { localDate: "2025-01-05", balanceMinor: int64Max - 1n },
      { localDate: "2025-01-06", balanceMinor: int64Max },
      { localDate: "2025-02-01", balanceMinor: int64Max },
    ]);
  });

  it("throws when the changes sum past 2^63-1", async () => {
    const client = fakeHistoryClient(int64Max - 2n, [
      ["2025-01-05", 2],
      ["2025-01-06", 1],
    ]);
    const error = await runReport(client, "netWorthHistory", range).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error instanceof ReportOverflowError).toBeTruthy();
  });

  it("throws when the changes sum below -2^63", async () => {
    const client = fakeHistoryClient(-(2n ** 63n) + 1n, [
      ["2025-01-05", -1],
      ["2025-01-06", -1],
    ]);
    await expect(runReport(client, "netWorthHistory", range)).rejects.toThrow("overflow");
  });

  it("treats a missing starting row as zero and does not repeat the end date", async () => {
    const client = {
      async query(sql: string) {
        return sql.includes("GROUP BY")
          ? { columns: ["local_date", "change_minor"], rows: [["2025-02-01", 7]] as Rows }
          : { columns: ["x"], rows: [] as Rows };
      },
    };
    const points = await runReport(client, "netWorthHistory", range);
    expect(points).toEqual([
      { localDate: "2025-01-01", balanceMinor: 0 },
      { localDate: "2025-02-01", balanceMinor: 7 },
    ]);
  });
});

describe("report parameter validation", () => {
  const neverQueried = {
    async query(): Promise<never> {
      throw new Error("queried");
    },
  };

  it("rejects a bad currency before any query", async () => {
    await expect(runReport(neverQueried, "netWorthHistory", { ...range, currency: "eur" })).rejects.toThrow(
      "invalid currency code: eur",
    );
    await expect(runReport(neverQueried, "netWorthHistory", { ...range, currency: "EURO" })).rejects.toThrow("currency");
  });

  it("rejects reversed, equal and malformed dates before any query", async () => {
    const bad = [
      { startDate: "2025-02-01", endDate: "2025-01-01" },
      { startDate: "2025-01-01", endDate: "2025-01-01" },
      { startDate: "2025-1-01", endDate: "2025-02-01" },
      { startDate: "2025-02-30", endDate: "2025-03-01" },
    ];
    for (const dates of bad) {
      await expect(runReport(neverQueried, "netWorthHistory", { ...range, ...dates })).rejects.toThrow(
        "invalid date range",
      );
    }
    await expect(
      runReport(neverQueried, "accountMonthlyStats", {
        accountId: "a",
        monthStart: "2025-02-01",
        monthEndExclusive: "2025-01-01",
      }),
    ).rejects.toThrow("invalid date range");
  });
});

describe("ParserValueValidation port", () => {
  it("isCurrencyCode", () => {
    expect(isCurrencyCode("EUR")).toBe(true);
    for (const bad of ["eur", "EU", "EURO", "E1R", "", "ÉUR"]) {
      expect(isCurrencyCode(bad)).toBe(false);
    }
  });

  it("isLocalDate", () => {
    for (const ok of ["2024-02-29", "2000-02-29", "2025-12-31"]) {
      expect(isLocalDate(ok)).toBe(true);
    }
    for (const bad of ["2023-02-29", "1900-02-29", "2025-13-01", "2025-00-10", "2025-01-00", "2025-4-01", "25-01-01", "2025/01/01", "2025-01-01 ", "٢٠٢٥-01-01"]) {
      expect(isLocalDate(bad)).toBe(false);
    }
  });
});
