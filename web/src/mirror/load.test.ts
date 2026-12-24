import mirror10 from "../../../spec/vectors/mirror-1.0.json";
import mirror11 from "../../../spec/vectors/mirror-1.1.json";
import mirror12 from "../../../spec/vectors/mirror-1.2.json";
import mirror13 from "../../../spec/vectors/mirror-1.3.json";
import mirror15 from "../../../spec/vectors/mirror-1.5.json";
import rejections13 from "../../../spec/vectors/mirror-rejections-1.3.json";
import rejections15 from "../../../spec/vectors/mirror-rejections-1.5.json";
import rejections from "../../../spec/vectors/mirror-rejections-v1.json";
import { describe, expect, it } from "../test/runner";
import { SpecError } from "../spec/errors";
import { type MirrorContent, parseMirror } from "../spec/mirror";
import { checkAnchors } from "./anchors";
import { MirrorClient } from "./client";
import { loadMirror } from "./load";

// One worker for the file. Every test starts with reset(), so order does not matter.
const db = new MirrorClient();

async function loaded(text: string, headerMinor: number, readerMinor = 1): Promise<MirrorContent> {
  const content = parseMirror(text, headerMinor, readerMinor);
  await db.reset();
  await loadMirror(db, content);

  return content;
}

async function count(table: string): Promise<number> {
  return Number((await db.query(`SELECT count(*) FROM ${table}`)).rows[0]?.[0]);
}

async function tableNames(): Promise<string[]> {
  return (await db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).rows.map((r) => String(r[0]));
}

describe("mirror loader", () => {
  it("loads mirror-1.0.json with the expected row counts and matching anchors", async () => {
    const content = await loaded(JSON.stringify(mirror10.content), 0);
    for (const [table, expected] of Object.entries(mirror10.row_counts)) {
      expect(await count(table)).toBe(expected);
    }
    expect((await tableNames()).includes("receipts")).toBe(false);
    expect(await checkAnchors(db, content.anchors)).toEqual([]);
  });

  it("loads mirror-1.1.json with the expected row counts and matching anchors", async () => {
    const content = await loaded(JSON.stringify(mirror11.content), 1);
    for (const [table, expected] of Object.entries(mirror11.row_counts)) {
      expect(await count(table)).toBe(expected);
    }
    expect(await checkAnchors(db, content.anchors)).toEqual([]);
  });

  it("creates only the tables of the content's minor", async () => {
    await loaded(JSON.stringify(mirror11.content), 1, 0);
    const names = await tableNames();
    expect(names.includes("receipts")).toBe(false);
    expect(names.includes("receipt_lines")).toBe(false);
    expect(names.includes("transactions")).toBe(true);
  });

  it("stores integers as integers and keeps non-ASCII text", async () => {
    await loaded(JSON.stringify(mirror11.content), 1);
    const types = await db.query("SELECT DISTINCT typeof(amount_minor) FROM transactions");
    expect(types.rows).toEqual([["integer"]]);
    const notes = await db.query("SELECT note FROM transactions WHERE note LIKE '%brûlée%'");
    expect(notes.rows.length).toBe(1);
  });
});

describe("mirror loader, schema 1.3", () => {
  it("loads mirror-1.3.json with the expected row counts and matching anchors", async () => {
    const content = await loaded(JSON.stringify(mirror13.content), 3, 3);
    for (const [table, expected] of Object.entries(mirror13.row_counts)) {
      expect(await count(table)).toBe(expected);
    }
    expect(await checkAnchors(db, content.anchors)).toEqual([]);
  });

  it("creates the review table only for 1.3 content", async () => {
    await loaded(JSON.stringify(mirror13.content), 3, 3);
    expect((await tableNames()).includes("transaction_review_reasons")).toBe(true);
    await loaded(JSON.stringify(mirror12.content), 2, 3);
    expect((await tableNames()).includes("transaction_review_reasons")).toBe(false);
    await loaded(JSON.stringify(mirror13.content), 3, 2);
    expect((await tableNames()).includes("transaction_review_reasons")).toBe(false);
  });

  it("keeps the reason open: an unknown and a 64-character reason load", async () => {
    await loaded(JSON.stringify(mirror13.content), 3, 3);
    const reasons = (await db.query("SELECT reason FROM transaction_review_reasons")).rows.map((r) => String(r[0]));
    expect(reasons.includes("future_reason")).toBe(true);
  });

  const accepted = rejections13.cases.filter((c) => c.expect.ok && c.header_minor === 3 && c.reader_minor === 3);
  for (const c of accepted) {
    it(`${c.name} loads`, async () => {
      const content = await loaded(JSON.stringify(c.content), 3, 3);
      expect(await count("transactions")).toBe(content.tables.transactions!.length);
    });
  }
});

describe("mirror loader, schema 1.5", () => {
  const productTables = ["product_texts", "products", "receipt_line_quantities"];

  it("loads mirror-1.5.json with the expected row counts and matching anchors", async () => {
    const content = await loaded(JSON.stringify(mirror15.content), 5, 5);
    for (const [table, expected] of Object.entries(mirror15.row_counts)) {
      expect(await count(table)).toBe(expected);
    }
    expect(await checkAnchors(db, content.anchors)).toEqual([]);
  });

  it("creates the product tables, empty, for older content with receipts, and not without", async () => {
    await loaded(JSON.stringify(mirror11.content), 1);
    for (const table of productTables) {
      expect(await count(table)).toBe(0);
    }
    await loaded(JSON.stringify(mirror10.content), 0);
    const names = await tableNames();
    expect(names.includes("transaction_reporting_dates")).toBe(true);
    expect(productTables.some((table) => names.includes(table))).toBe(false);
  });

  for (const c of rejections15.cases.filter((c) => c.expect.ok)) {
    it(`${c.name} loads`, async () => {
      const content = await loaded(JSON.stringify(c.content), c.header_minor, c.reader_minor);
      expect(await count("receipt_lines")).toBe(content.tables.receipt_lines!.length);
    });
  }
});

describe("mirror loader, constraint failures of 1.3 and 1.5", () => {
  const listed = [...rejections13.cases, ...rejections15.cases].filter((c) => c.expect.code === "mirror.constraint");

  it("has the 22 cases", () => {
    expect(listed.length).toBe(22);
  });

  for (const c of listed) {
    it(`${c.name} is mirror.constraint at ${c.expect.table} row ${c.expect.row}`, async () => {
      const content = parseMirror(JSON.stringify(c.content), c.header_minor, c.reader_minor);
      await db.reset();
      let error: unknown;
      try {
        await loadMirror(db, content);
      } catch (caught) {
        error = caught;
      }
      if (!(error instanceof SpecError)) {
        throw new Error(`expected a SpecError, got ${String(error)}`);
      }
      expect(error.code).toBe("mirror.constraint");
      expect(error.location).toEqual({ table: c.expect.table, row: c.expect.row });
      expect(await count(c.expect.table!)).toBe(0);
    });
  }
});

describe("mirror loader, constraint failures", () => {
  // The 14 cases of mirror-rejections-v1.json that only the DDL can see (M8 left them waiting).
  const cases = rejections.cases.filter((c) => c.expect.code === "mirror.constraint");

  it("has the 14 cases", () => {
    expect(cases.length).toBe(14);
  });

  for (const c of cases) {
    it(`${c.name} is mirror.constraint at ${c.expect.table} row ${c.expect.row}`, async () => {
      const text = (c as { content_text?: string }).content_text ?? JSON.stringify(c.content);
      const content = parseMirror(text, c.header_minor, c.reader_minor);
      await db.reset();
      let error: unknown;
      try {
        await loadMirror(db, content);
      } catch (caught) {
        error = caught;
      }
      if (!(error instanceof SpecError)) {
        throw new Error(`expected a SpecError, got ${String(error)}`);
      }
      expect(error.code).toBe("mirror.constraint");
      expect(error.location).toEqual({ table: c.expect.table, row: c.expect.row });
      // The inserts were rolled back: the tables exist and are empty.
      expect(await count(c.expect.table!)).toBe(0);
    });
  }
});

describe("mirror anchors", () => {
  // The fixture's anchors (mirror-1.1.json) are consistent. Changing the amount of one ledger entry
  // by one minor unit must change exactly one recomputed anchor row, which a hand derivation gives:
  //
  // anchors.months is 2026-07 .. 2026-10. An account balance is the sum of debits minus credits over
  // the entries on that account's user_account ledger account. A category-month net is the same sum
  // (reversed for income) over the entries on the category's ledger account, for a transaction dated
  // in that month.
  //
  // (a) Entry 0042C157-... is the 800000 debit of the opening balance of account 0A112BD6-... (EUR)
  //     on a user_account ledger account. Raising it to 800001 raises that balance from 850000 to
  //     850001 and touches no category ledger account. So exactly one mismatch: account 0A112BD6-...
  //     expected 850000, actual 850001.
  // (b) Entry 05C4EFD3-... is a 5683 debit on the expense category ledger account of category
  //     8B8714C7-... (EUR), transaction dated 2026-10-25. It is the only entry of that category,
  //     currency and month, and the shipped net is 5683. Raising it to 5684 makes the recomputed net
  //     5684 and touches no user account. So exactly one mismatch: category 8B8714C7-... EUR 2026-10
  //     expected 5683, actual 5684.
  // (c) Entry 0027542B-... is a 5469 debit on an expense category, dated 2024-10-04, outside the four
  //     months. Changing it changes no anchor: no mismatch.
  // (d) Changing (a) and (b) together gives exactly those two mismatches, accounts before categories.
  const accountEntry = "0042C157-5AE5-4822-A85B-DB300BA75CA3";
  const categoryEntry = "05C4EFD3-7DA4-4A5A-BCD9-17CD4838E337";
  const outsideEntry = "0027542B-2DFC-4401-BA71-3117D2403EC4";
  const account = "0A112BD6-C903-4135-9F01-B31AEEC0E050";
  const category = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78";

  async function mismatchesAfterRaising(...entryIds: string[]) {
    const changed = structuredClone(mirror11.content);
    for (const id of entryIds) {
      const entry = changed.tables.ledger_entries.find((e) => e.id === id);
      if (entry === undefined) {
        throw new Error(`no ledger entry ${id}`);
      }
      entry.amount_minor += 1;
    }
    const content = await loaded(JSON.stringify(changed), 1);

    return checkAnchors(db, content.anchors);
  }

  it("(a) a user-account entry mismatches exactly one account", async () => {
    expect(await mismatchesAfterRaising(accountEntry)).toEqual([
      { kind: "account", accountId: account, expected: { currency: "EUR", balanceMinor: 850000 }, actual: { currency: "EUR", balanceMinor: 850001 } },
    ]);
  });

  it("(b) a category entry mismatches exactly one category and month", async () => {
    expect(await mismatchesAfterRaising(categoryEntry)).toEqual([
      { kind: "category", categoryId: category, currency: "EUR", month: "2026-10", expected: 5683, actual: 5684 },
    ]);
  });

  it("(c) an entry outside the four months mismatches nothing", async () => {
    expect(await mismatchesAfterRaising(outsideEntry)).toEqual([]);
  });

  it("(d) two changes give exactly two mismatches, accounts first", async () => {
    const result = await mismatchesAfterRaising(categoryEntry, accountEntry);
    expect(result.map((m) => m.kind)).toEqual(["account", "category"]);
  });

  it("reports a shipped row with no recomputed row, and the other way round", async () => {
    const changed = structuredClone(mirror11.content);
    const content = await loaded(JSON.stringify(changed), 1);
    const extra = { ...content.anchors, account_balances: [...content.anchors.account_balances, { account_id: "ZZZ", balance_minor: 7, currency: "EUR" }], category_months: content.anchors.category_months.slice(1) };
    const result = await checkAnchors(db, extra);
    expect(result.length).toBe(2);
    expect(result[0]).toEqual({ kind: "account", accountId: "ZZZ", expected: { currency: "EUR", balanceMinor: 7 }, actual: null });
    expect(result[1]).toEqual({ kind: "category", ...(result[1] as object), expected: null });
  });
});
