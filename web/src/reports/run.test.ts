import type { SqlValue } from "../db/protocol";
import { describe, expect, it } from "../test/runner";
import { intColumn } from "./columns";
import { registry } from "./registry";
import { defineReport } from "./spec";
import { executeReport, runReport } from "./run";

interface Call {
  sql: string;
  params: readonly SqlValue[];
}

function fakeClient(columns: string[], rows: SqlValue[][]) {
  const calls: Call[] = [];

  return {
    calls,
    async query(sql: string, params: readonly SqlValue[]) {
      calls.push({ sql, params });

      return { columns, rows };
    },
  };
}

describe("executeReport", () => {
  it("passes the bound params through in order and maps the rows", async () => {
    const spec = defineReport({
      sql: "SELECT ?, ?, ?",
      bind: (p: { from: string; to: string; limit: number }) => [p.from, p.to, p.limit],
      map: (rows, columns) => ({ columns, total: rows.map((row) => intColumn(row, 0, "n")) }),
      sampleParams: { from: "a", to: "b", limit: 1 },
    });
    const client = fakeClient(["n"], [[3], [4]]);
    const result = await executeReport(client, spec, { to: "2025-01", from: "2024-01", limit: 9 });
    expect(client.calls).toEqual([{ sql: "SELECT ?, ?, ?", params: ["2024-01", "2025-01", 9] }]);
    expect(result).toEqual({ columns: ["n"], total: [3, 4] });
  });

  it("lets a mapping error escape", async () => {
    const client = fakeClient(["n"], [[1.5]]);
    const spec = defineReport({
      sql: "x",
      bind: () => [],
      map: (rows: readonly (readonly SqlValue[])[]) => rows.map((row) => intColumn(row, 0, "n")),
      sampleParams: undefined,
    });
    await expect(executeReport(client, spec, undefined)).rejects.toThrow("must be an integer");
  });
});

describe("runReport", () => {
  it("sends the registered SQL and maps the result", async () => {
    const client = fakeClient(
      ["currency", "debit", "credit"],
      [["EUR", 100, 100]],
    );
    const result = await runReport(client, "ledgerIntegrity", {});
    expect(client.calls).toEqual([{ sql: registry.ledgerIntegrity.sql, params: [] }]);
    expect(result).toEqual([{ currency: "EUR", debit: 100, credit: 100 }]);
  });

  it("fails on a fractional total", async () => {
    const client = fakeClient(["currency", "debit", "credit"], [["EUR", 100.5, 100]]);
    await expect(runReport(client, "ledgerIntegrity", {})).rejects.toThrow("column debit must be an integer");
  });
});

describe("accountBalances mapping", () => {
  it("rejects an account type outside the CHECK constraint values", async () => {
    const columns = ["id", "name", "type", "currency", "balance_minor"];
    const client = fakeClient(columns, [["1", "A", "brokerage", "EUR", 5]]);
    await expect(runReport(client, "accountBalances", { includeArchived: false })).rejects.toThrow(
      "invalid account type: brokerage",
    );
  });

  it("binds includeArchived as 1 or 0", async () => {
    const client = fakeClient(["id", "name", "type", "currency", "balance_minor"], []);
    await runReport(client, "accountBalances", { includeArchived: true });
    await runReport(client, "accountBalances", { includeArchived: false });
    expect(client.calls.map((c) => c.params)).toEqual([[1], [0]]);
  });
});
