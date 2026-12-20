import mirror13 from "../../../spec/vectors/mirror-1.3.json";
import { queryOf, readChoices } from "../entry/choices";
import { MirrorClient } from "../mirror/client";
import { loadMirror } from "../mirror/load";
import type { ReportClient } from "../reports/run";
import { parseMirror } from "../spec/mirror";
import { describe, expect, it } from "../test/runner";
import { type ReviewItem, loadReview } from "./reviewData";
import { categoryHints, dateChoices, payeeHints, yearBefore } from "./reviewHints";

const today = "2026-11-10";
const account = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2";
const household = "80A8FBCB-83E2-4144-A94D-16F33690525D";
const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const dining = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78";
const uncategorized = "D70604DE-89C7-4500-8CB8-5A2552658A89";
const shop = "AAAAAAAA-0000-4000-8000-000000000001";
const mixed = "AAAAAAAA-0000-4000-8000-000000000002";
const lonely = "AAAAAAAA-0000-4000-8000-000000000003";

let serial = 0;

interface Row {
  readonly payee: string | null;
  readonly category: string | null;
  readonly date: string;
  /** An active review reason on this row. */
  readonly reason?: string;
}

/** mirror-1.3.json plus three payees and the given expenses, so each count is known exactly. */
async function clientWith(rows: readonly Row[]): Promise<{ client: ReportClient; ids: string[] }> {
  const content = structuredClone(mirror13.content) as unknown as { tables: Record<string, Record<string, unknown>[]> };
  const tables = content.tables;
  for (const [id, name] of [
    [shop, "Hint Shop"],
    [mixed, "Mixed Shop"],
    [lonely, "Lonely Shop"],
  ]) {
    tables["payees"]!.push({ id, name, normalized_name: name!.toLowerCase(), deleted_at: null, merged_into_payee_id: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" });
  }
  const ids: string[] = [];
  for (const row of rows) {
    serial++;
    const id = `BBBBBBBB-0000-4000-8000-${String(serial).padStart(12, "0")}`;
    ids.push(id);
    tables["transactions"]!.push({
      id, type: "expense", transaction_date: row.date, amount_minor: 1000, currency: "EUR", account_id: account,
      to_account_id: null, to_amount_minor: null, to_currency: null, category_id: row.category, payee_id: row.payee,
      note: null, target_balance_minor: null, linked_transaction_id: null, source: "manual",
      created_at: `${row.date}T12:00:00Z`, updated_at: `${row.date}T12:00:00Z`, semantic_revision: 0,
    });
    if (row.reason !== undefined) {
      tables["transaction_review_reasons"]!.push({ transaction_id: id, reason: row.reason, status: "active", created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z" });
    }
  }
  const client = new MirrorClient();
  await loadMirror(client, parseMirror(JSON.stringify(content), 3));

  return { client: client as unknown as ReportClient, ids };
}

async function itemOf(client: ReportClient, id: string): Promise<ReviewItem> {
  const groups = await loadReview(queryOf(client));
  const found = groups.flatMap((g) => g.items).find((i) => i.id === id);
  if (found === undefined) {
    throw new Error(`no review item ${id}`);
  }

  return found;
}

describe("review hints (RD10)", () => {
  it("the usual category ignores flagged transactions and anything older than 12 months", async () => {
    const { client, ids } = await clientWith([
      { payee: shop, category: uncategorized, date: "2026-11-01", reason: "uncategorized" },
      { payee: shop, category: household, date: "2026-08-03" },
      { payee: shop, category: household, date: "2026-09-03" },
      { payee: shop, category: household, date: "2026-10-03" },
      // Four flagged Groceries rows would win if they were counted.
      ...[1, 2, 3, 4].map((n) => ({ payee: shop, category: groceries, date: `2026-10-1${String(n)}`, reason: "missing_payee" })),
      // So would two from more than a year ago.
      { payee: shop, category: dining, date: "2025-11-10" },
      { payee: shop, category: dining, date: "2025-06-01" },
    ]);
    const hints = await categoryHints(queryOf(client), await itemOf(client, ids[0]!), await readChoices(client), today);
    expect(JSON.stringify(hints.usual)).toBe(JSON.stringify({ categoryId: household, count: 3, total: 3 }));
    expect(hints.choices[0]).toBe(household);
    expect(hints.choices.length).toBe(4);
    expect(hints.choices.includes(uncategorized)).toBe(false);
    expect(new Set(hints.choices).size).toBe(hints.choices.length);
  });

  it("counts the usual category against every counted transaction of the payee: 3 of 4", async () => {
    const { client, ids } = await clientWith([
      { payee: mixed, category: uncategorized, date: "2026-11-01", reason: "uncategorized" },
      { payee: mixed, category: household, date: "2026-03-03" },
      { payee: mixed, category: household, date: "2026-04-03" },
      { payee: mixed, category: household, date: "2026-05-03" },
      { payee: mixed, category: dining, date: "2026-06-03" },
    ]);
    const hints = await categoryHints(queryOf(client), await itemOf(client, ids[0]!), await readChoices(client), today);
    expect(JSON.stringify(hints.usual)).toBe(JSON.stringify({ categoryId: household, count: 3, total: 4 }));
    expect(hints.choices.slice(0, 2).join(",")).toBe(`${household},${dining}`);
  });

  it("offers no usual category without history, nor without a payee, but still recent categories", async () => {
    const { client, ids } = await clientWith([
      { payee: lonely, category: uncategorized, date: "2026-11-01", reason: "uncategorized" },
      { payee: null, category: uncategorized, date: "2026-11-02", reason: "uncategorized" },
    ]);
    const choices = await readChoices(client);
    for (const id of ids) {
      const hints = await categoryHints(queryOf(client), await itemOf(client, id), choices, today);
      expect(hints.usual).toBe(null);
      expect(hints.choices.length > 0).toBe(true);
      expect(hints.choices.includes(uncategorized)).toBe(false);
    }
  });

  it("never offers the transaction's own category, so a suggested category is not offered back", async () => {
    const { client, ids } = await clientWith([
      { payee: shop, category: household, date: "2026-11-01", reason: "suggested_new_category" },
      { payee: shop, category: household, date: "2026-10-03" },
    ]);
    const hints = await categoryHints(queryOf(client), await itemOf(client, ids[0]!), await readChoices(client), today);
    expect(hints.usual).toBe(null);
    expect(hints.choices.includes(household)).toBe(false);
  });

  it("offers the payees most used with the category in the last 90 days, and none without a category", async () => {
    const { client, ids } = await clientWith([
      { payee: null, category: household, date: "2026-11-01", reason: "missing_payee" },
      { payee: null, category: null, date: "2026-11-02", reason: "missing_payee" },
      { payee: shop, category: household, date: "2026-10-01" },
      { payee: shop, category: household, date: "2026-10-02" },
      { payee: shop, category: household, date: "2026-10-03" },
      { payee: mixed, category: household, date: "2026-10-04" },
      // Flagged or older than 90 days: not counted.
      ...[1, 2, 3, 4].map((n) => ({ payee: lonely, category: household, date: `2026-10-1${String(n)}`, reason: "low_confidence_date" })),
      { payee: lonely, category: household, date: "2026-08-01" },
    ]);
    const choices = await readChoices(client);
    const hints = await payeeHints(queryOf(client), await itemOf(client, ids[0]!), choices, today);
    expect(hints[0]?.payeeId).toBe(shop);
    expect(hints[0]?.count).toBe(3);
    expect(hints.some((h) => h.payeeId === mixed)).toBe(true);
    expect(hints.some((h) => h.payeeId === lonely)).toBe(false);
    expect((await payeeHints(queryOf(client), await itemOf(client, ids[1]!), choices, today)).length).toBe(0);
  });

  it("offers the day and two days on each side, never after today", () => {
    expect(dateChoices("2026-11-05", today).join(",")).toBe("2026-11-03,2026-11-04,2026-11-05,2026-11-06,2026-11-07");
    expect(dateChoices("2026-11-09", today).join(",")).toBe("2026-11-07,2026-11-08,2026-11-09,2026-11-10");
    expect(dateChoices("2026-03-01", today).join(",")).toBe("2026-02-27,2026-02-28,2026-03-01,2026-03-02,2026-03-03");
    expect(yearBefore(today)).toBe("2025-11-10");
  });
});
