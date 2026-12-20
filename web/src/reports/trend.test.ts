import type { SqlValue } from "../db/protocol";
import { describe, expect, it } from "../test/runner";
import { ReportOverflowError } from "./errors";
import { runReport } from "./run";
import { foldTrendActivity } from "./trend";
import type { TrendLedgerActivity } from "./trendReports";

function act(
  categoryID: string,
  ledgerAccountKind: string,
  month: string,
  side: string,
  amountMinor: number | bigint,
): TrendLedgerActivity {
  return { categoryID, ledgerAccountKind, month, side, amountMinor };
}

describe("foldTrendActivity", () => {
  it("nets spending as debit - credit and income as credit - debit, per category and month", () => {
    const folded = foldTrendActivity([
      act("food", "expense_category", "2025-12", "debit", 1000),
      act("food", "expense_category", "2025-12", "debit", 500),
      act("food", "expense_category", "2025-12", "credit", 200),
      act("food", "expense_category", "2026-01", "debit", 7),
      act("pay", "income_category", "2025-12", "credit", 3000),
      act("pay", "income_category", "2025-12", "debit", 100),
      act("home", "expense_category", "2025-12", "credit", 50),
    ]);
    expect(folded).toEqual([
      { categoryID: "food", ledgerAccountKind: "expense_category", month: "2025-12", netMinor: 1300 },
      { categoryID: "food", ledgerAccountKind: "expense_category", month: "2026-01", netMinor: 7 },
      { categoryID: "pay", ledgerAccountKind: "income_category", month: "2025-12", netMinor: 2900 },
      { categoryID: "home", ledgerAccountKind: "expense_category", month: "2025-12", netMinor: -50 },
    ]);
  });

  it("is empty for no rows", () => {
    expect(foldTrendActivity([])).toEqual([]);
  });

  it("keeps values beyond 2^53 exact, as bigint", () => {
    const big = 2n ** 60n;
    const folded = foldTrendActivity([
      act("a", "expense_category", "2025-01", "debit", big),
      act("a", "expense_category", "2025-01", "debit", 1),
    ]);
    expect(folded[0]?.netMinor).toBe(big + 1n);
  });

  it("accepts exactly 2^63-1 and throws one past it", () => {
    const max = 2n ** 63n - 1n;
    expect(foldTrendActivity([act("a", "expense_category", "m", "debit", max)])[0]?.netMinor).toBe(max);
    expect(() =>
      foldTrendActivity([
        act("a", "expense_category", "m", "debit", max),
        act("a", "expense_category", "m", "debit", 1),
      ]),
    ).toThrow("overflow");
    let error: unknown;
    try {
      foldTrendActivity([act("a", "income_category", "m", "debit", max), act("a", "income_category", "m", "debit", 2)]);
    } catch (e) {
      error = e;
    }
    expect(error instanceof ReportOverflowError).toBeTruthy();
  });

  it("rejects an unknown side or ledger account kind", () => {
    expect(() => foldTrendActivity([act("a", "expense_category", "m", "left", 1)])).toThrow("side");
    expect(() => foldTrendActivity([act("a", "opening_equity", "m", "debit", 1)])).toThrow("kind");
  });
});

function fakeClient(columns: string[], rows: SqlValue[][]) {
  const calls: { sql: string; params: readonly SqlValue[] }[] = [];

  return {
    calls,
    async query(sql: string, params: readonly SqlValue[]) {
      calls.push({ sql, params });

      return { columns, rows };
    },
  };
}

const activityColumns = ["category_id", "ledger_account_kind", "month", "side", "amount_minor"];

describe("trend reports", () => {
  it("bind in Swift's order", async () => {
    const meta = fakeClient(["id", "name", "kind", "system_role", "is_archived", "icon_name", "tint_name"], []);
    await runReport(meta, "trendCategoryMetadata", { currency: "EUR", throughDate: "2026-01-31" });
    expect(meta.calls[0]?.params).toEqual(["EUR", "2026-01-31"]);
    const year = fakeClient(["m"], []);
    await runReport(year, "trendEarliestYear", { currency: "RON", throughDate: "2026-01-31" });
    expect(year.calls[0]?.params).toEqual(["RON", "2026-01-31"]);
    const activity = fakeClient(activityColumns, []);
    await runReport(activity, "trendLedgerActivity", {
      startDate: "2025-11-01",
      endDateExclusive: "2026-02-01",
      currency: "EUR",
    });
    expect(activity.calls[0]?.params).toEqual(["EUR", "2025-11-01", "2026-02-01"]);
  });

  it("metadata maps unknown role, icon and tint to null", async () => {
    const client = fakeClient(
      ["id", "name", "kind", "system_role", "is_archived", "icon_name", "tint_name"],
      [["c", "N", "expense", "weird", 1, "rocket", "plaid"]],
    );
    const rows = await runReport(client, "trendCategoryMetadata", { currency: "EUR", throughDate: "2026-01-31" });
    expect(rows).toEqual([
      { id: "c", name: "N", kind: "expense", systemRole: null, isArchived: true, icon: null, tint: null },
    ]);
  });

  it("earliest year is null for a NULL cell or no row, and the text otherwise", async () => {
    const params = { currency: "EUR", throughDate: "2026-01-31" };
    expect(await runReport(fakeClient(["m"], [[null]]), "trendEarliestYear", params)).toBe(null);
    expect(await runReport(fakeClient(["m"], []), "trendEarliestYear", params)).toBe(null);
    expect(await runReport(fakeClient(["m"], [["2024"]]), "trendEarliestYear", params)).toBe("2024");
  });

  it("activity throws on a NULL category_id or a fractional amount", async () => {
    const params = { startDate: "2025-11-01", endDateExclusive: "2026-02-01", currency: "EUR" };
    const nullCategory = fakeClient(activityColumns, [[null, "expense_category", "2025-11", "debit", 5]]);
    await expect(runReport(nullCategory, "trendLedgerActivity", params)).rejects.toThrow("category_id");
    const fraction = fakeClient(activityColumns, [["c", "expense_category", "2025-11", "debit", 5.5]]);
    await expect(runReport(fraction, "trendLedgerActivity", params)).rejects.toThrow("integer");
  });

  it("a bad currency, throughDate or date range throws before querying", async () => {
    const client = fakeClient([], []);
    await expect(runReport(client, "trendEarliestYear", { currency: "eur", throughDate: "2026-01-31" })).rejects.toThrow(
      "invalid currency",
    );
    await expect(runReport(client, "trendCategoryMetadata", { currency: "EUR", throughDate: "2026-02-30" })).rejects.toThrow(
      "invalid date",
    );
    await expect(
      runReport(client, "trendLedgerActivity", { startDate: "2026-02-01", endDateExclusive: "2025-11-01", currency: "EUR" }),
    ).rejects.toThrow("invalid date range");
    expect(client.calls.length).toBe(0);
  });
});
