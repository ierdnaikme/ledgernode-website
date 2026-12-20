import type { CategoryTransaction } from "../reports/registry";
import { describe, expect, it } from "../test/runner";
import { compareTransactions, type TransactionSortKey } from "./categoriesSort";
import type { Direction } from "./sort";

function tx(id: string, date: string, payeeName: string | null, amountMinor: number | bigint, note: string | null): CategoryTransaction {
  return { transactionID: id, date, payeeName, amountMinor, note };
}

function order(rows: readonly CategoryTransaction[], key: TransactionSortKey, direction: Direction): string {
  return [...rows].sort(compareTransactions({ key, direction }, "en")).map((row) => row.transactionID).join(",");
}

describe("compareTransactions", () => {
  it("compares amounts exactly, mixing number and bigint, with refunds below zero", () => {
    const rows = [tx("a", "2026-01-01", null, 5, null), tx("b", "2026-01-01", null, 2n ** 60n, null), tx("c", "2026-01-01", null, -300n, null), tx("d", "2026-01-01", null, 2n ** 60n + 1n, null)];
    expect(order(rows, "amount", "descending")).toBe("d,b,a,c");
    expect(order(rows, "amount", "ascending")).toBe("c,a,b,d");
  });

  it("sorts dates as strings", () => {
    const rows = [tx("a", "2026-03-01", null, 1, null), tx("b", "2025-12-31", null, 1, null), tx("c", "2026-01-15", null, 1, null)];
    expect(order(rows, "date", "ascending")).toBe("b,c,a");
    expect(order(rows, "date", "descending")).toBe("a,c,b");
  });

  it("sorts text without regard to case or accents, numbers naturally", () => {
    const rows = [tx("a", "2026-01-01", "shop 10", 1, null), tx("b", "2026-01-02", "Éclair", 1, null), tx("c", "2026-01-03", "Shop 9", 1, null), tx("d", "2026-01-04", "eclair", 1, null)];
    expect(order(rows, "payee", "ascending")).toBe("b,d,c,a");
  });

  it("puts empty payees and notes last in both directions", () => {
    const rows = [tx("a", "2026-01-01", null, 1, ""), tx("b", "2026-01-02", "Zed", 1, "x"), tx("c", "2026-01-03", "Abe", 1, null), tx("d", "2026-01-04", "", 1, "y")];
    expect(order(rows, "payee", "ascending")).toBe("c,b,a,d");
    expect(order(rows, "payee", "descending")).toBe("b,c,a,d");
    expect(order(rows, "note", "ascending")).toBe("b,d,a,c");
    expect(order(rows, "note", "descending")).toBe("d,b,a,c");
  });

  it("breaks ties by date, then id, whatever the direction", () => {
    const rows = [tx("z", "2026-01-02", "P", 7, null), tx("b", "2026-01-01", "P", 7, null), tx("a", "2026-01-01", "P", 7, null)];
    expect(order(rows, "amount", "descending")).toBe("a,b,z");
    expect(order(rows, "amount", "ascending")).toBe("a,b,z");
    expect(order(rows, "payee", "descending")).toBe("a,b,z");
  });
});
