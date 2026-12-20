import type { SqlValue } from "../db/protocol";
import { describe, expect, it } from "../test/runner";
import { runReport } from "./run";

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

const window = { startDate: "2025-01-01", endDateExclusive: "2025-02-01", currency: "EUR" };
const activityColumns = [
  "id",
  "name",
  "system_role",
  "is_archived",
  "icon_name",
  "tint_name",
  "currency",
  "net_spending_minor",
  "transaction_count",
];

describe("reporting reports", () => {
  it("bind currency, start, end in Swift's order", async () => {
    const client = fakeClient(["spending_minor"], []);
    await runReport(client, "spendingTotal", window);
    expect(client.calls[0]?.params).toEqual(["EUR", "2025-01-01", "2025-02-01"]);
  });

  it("categoryActivity maps unknown or NULL role, icon and tint to null instead of throwing", async () => {
    const client = fakeClient(activityColumns, [
      ["c1", "Odd", "mystery_role", 1, "rocket.fill", "chartreuse", "EUR", 100, 2],
      ["c2", "Plain", null, 0, null, null, "EUR", 50, 1],
      ["c3", "Known", "uncategorized_income", 0, "phone.fill", "brown", "EUR", 5, 1],
    ]);
    const rows = await runReport(client, "categoryActivity", window);
    expect(rows[0]).toEqual({
      categoryID: "c1",
      name: "Odd",
      currency: "EUR",
      netSpendingMinor: 100,
      transactionCount: 2,
      systemRole: null,
      isArchived: true,
      icon: null,
      tint: null,
    });
    expect(rows[1]?.systemRole).toBe(null);
    expect(rows[2]).toEqual({
      categoryID: "c3",
      name: "Known",
      currency: "EUR",
      netSpendingMinor: 5,
      transactionCount: 1,
      systemRole: "uncategorized_income",
      isArchived: false,
      icon: "phone.fill",
      tint: "brown",
    });
  });

  it("categoryActivity still throws on a fractional amount or a bad is_archived", async () => {
    const bad = fakeClient(activityColumns, [["c", "n", null, 0, null, null, "EUR", 1.5, 1]]);
    await expect(runReport(bad, "categoryActivity", window)).rejects.toThrow("integer");
    const flag = fakeClient(activityColumns, [["c", "n", null, 2, null, null, "EUR", 1, 1]]);
    await expect(runReport(flag, "categoryActivity", window)).rejects.toThrow("0 or 1");
  });

  it("totals are 0 when there is no row", async () => {
    expect(await runReport(fakeClient(["income_minor"], []), "incomeTotal", window)).toBe(0);
    expect(await runReport(fakeClient(["spending_minor"], [[null]]), "spendingTotal", window)).toBe(0);
  });

  it("a bad currency or date window throws before querying", async () => {
    const client = fakeClient([], []);
    for (const name of ["categoryActivity", "monthlyNetSpending", "spendingTotal", "incomeTotal"] as const) {
      await expect(runReport(client, name, { ...window, currency: "eur" })).rejects.toThrow("invalid currency");
      await expect(
        runReport(client, name, { ...window, startDate: "2025-02-01", endDateExclusive: "2025-01-01" }),
      ).rejects.toThrow("invalid date range");
      await expect(runReport(client, name, { ...window, endDateExclusive: "2025-13-01" })).rejects.toThrow(
        "invalid date range",
      );
    }
    expect(client.calls.length).toBe(0);
  });

  it("payee and year-over-year SQL ports validate parameters before querying", async () => {
    const client = fakeClient([], []);
    for (const name of ["payeeActivity", "withoutPayeeNetSpending"] as const) {
      await expect(runReport(client, name, { ...window, currency: "eur" })).rejects.toThrow("invalid currency");
      await expect(
        runReport(client, name, { ...window, startDate: "2025-02-01", endDateExclusive: "2025-01-01" }),
      ).rejects.toThrow("invalid date range");
    }
    for (const name of ["payeeMonthlyActivity", "payeeTransactions"] as const) {
      await expect(
        runReport(client, name, { payeeID: "p1", ...window, currency: "12" }),
      ).rejects.toThrow("invalid currency");
      await expect(
        runReport(client, name, { payeeID: "p1", ...window, startDate: "2025-01-01", endDateExclusive: "2025-01-01" }),
      ).rejects.toThrow("invalid date range");
    }
    await expect(runReport(client, "firstSpendingRecordDate", { currency: "eu" })).rejects.toThrow("invalid currency");
    await expect(
      runReport(client, "yearOverYearCategoryActivity", {
        currency: "EUR",
        thisStartDate: "2026-09-01",
        thisEndDateExclusive: "2026-10-01",
        lastStartDate: "2025-10-01",
        lastEndDateExclusive: "2025-09-01",
      }),
    ).rejects.toThrow("invalid date range");
    expect(client.calls.length).toBe(0);
  });
});
