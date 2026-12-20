import mirror11 from "../../../spec/vectors/mirror-1.1.json";
import { MirrorClient } from "../mirror/client";
import { loadMirror } from "../mirror/load";
import { fixtureClient } from "../reports/fixture";
import { parseMirror } from "../spec/mirror";
import { describe, expect, it } from "../test/runner";
import { type Filter, type NewFilter, presetRange, defaultSort, parseAmount, isComplete, type SortChoice } from "./filters";
import { buildListQuery, buildTotalsQuery, likePattern, loadTransactions, type TransactionsQuery } from "./transactionsQuery";

// The expected numbers below were worked out from spec/vectors/mirror-1.1.json (215 transactions:
// 167 EUR and 48 RON) with a throwaway script that does not use this module, then read back by hand.
// Net is income minus spending over income, expense and refund rows, in minor units.

interface Named {
  readonly id: string;
  readonly name: string;
}
const tables = mirror11.content.tables;
const idOf = (rows: readonly Named[], name: string): string => {
  const row = rows.find((r) => r.name === name);
  if (row === undefined) {
    throw new Error(`fixture has no ${name}`);
  }

  return row.id;
};
const category = (name: string): string => idOf(tables.categories, name);
const account = (name: string): string => idOf(tables.user_accounts, name);
const tag = (name: string): string => idOf(tables.tags, name);
const payee = (name: string): string => idOf(tables.payees, name);

let nextKey = 1;
const filter = (f: NewFilter): Filter => ({ ...f, key: nextKey++ });
const query = (filters: Filter[], extra: Partial<TransactionsQuery> = {}): TransactionsQuery => ({
  filters,
  search: "",
  sort: defaultSort,
  limit: 1000,
  ...extra,
});

async function totalsOf(client: MirrorClient, q: TransactionsQuery) {
  const page = await loadTransactions(client, q);

  return {
    count: page.totals.count,
    rows: page.rows.length,
    byCurrency: Object.fromEntries(page.totals.byCurrency.map((c) => [c.currency, `${String(c.count)}:${String(c.netMinor)}`])),
  };
}

describe("transactions query: counts and totals on mirror-1.1.json", () => {
  const cases: { name: string; filters: NewFilter[]; search?: string; count: number; byCurrency: Record<string, string> }[] = [
    {
      // 215 rows in all: EUR 167 (net +4,039,079), RON 48 (net -48,252). Income rows add, expense rows subtract.
      name: "no filter",
      filters: [],
      count: 215,
      byCurrency: { EUR: "167:4039079", RON: "48:-48252" },
    },
    {
      // Dates 2026-09-01..2026-09-30 inclusive: 7 EUR rows (net +167,345) and 2 RON rows (net -37,044).
      // The RON rows are the two Sep expenses seen in the Categories test (Dining out 11388 + Groceries 25656).
      name: "date between",
      filters: [{ field: "date", op: "between", values: ["2026-09-01", "2026-09-30"] }],
      count: 9,
      byCurrency: { EUR: "7:167345", RON: "2:-37044" },
    },
    {
      // Groceries, including the two split transactions that carry a Groceries leg
      // (2026-01-18 and 2026-09-12): 54 EUR (-403,728) and 26 RON (-513,542) = 80.
      name: "category is one of, split matches by leg",
      filters: [{ field: "category", op: "oneOf", values: [category("Groceries")] }],
      count: 80,
      byCurrency: { EUR: "54:-403728", RON: "26:-513542" },
    },
    {
      // Groceries or Household. The two splits carry both categories and count once each. Household
      // adds two EUR rows beyond Groceries, the 2025-11-20 expense (-8,999) and the 2025-12-05 refund
      // (+8,999): 82 rows, and the EUR net is unchanged because those two cancel.
      name: "multi-value chip matches any of its values",
      filters: [{ field: "category", op: "oneOf", values: [category("Groceries"), category("Household")] }],
      count: 82,
      byCurrency: { EUR: "56:-403728", RON: "26:-513542" },
    },
    {
      // Everything except the 80 Groceries rows: 135 = 215 - 80 (EUR 113, RON 22). A row without
      // a category (a transfer or an opening balance) is kept, not dropped as NULL.
      name: "category is not one of",
      filters: [{ field: "category", op: "notOneOf", values: [category("Groceries")] }],
      count: 135,
      byCurrency: { EUR: "113:4442807", RON: "22:465290" },
    },
    {
      // The system roles (Uncategorized Expense / Income): 4 EUR rows, net +5,589.
      name: "category uncategorized",
      filters: [{ field: "category", op: "uncategorized", values: [] }],
      count: 4,
      byCurrency: { EUR: "4:5589" },
    },
    {
      // Savings is the opening balance (not summed) and the destination of the 500.00 "Rainy day fund"
      // transfer: 2 rows, net 0 because neither type is summed.
      name: "account is one of covers both sides of a transfer",
      filters: [{ field: "account", op: "oneOf", values: [account("Savings")] }],
      count: 2,
      byCurrency: { EUR: "2:0" },
    },
    {
      // Not Current account: the 48 RON rows (Travel wallet) and Savings's opening balance. The
      // transfer leaves Current account, so it is out: 49 rows = 48 RON + 1 EUR.
      name: "account is not one of",
      filters: [{ field: "account", op: "notOneOf", values: [account("Current account")] }],
      count: 49,
      byCurrency: { EUR: "1:0", RON: "48:-48252" },
    },
    {
      // The one transfer (500.00) and the one refund (+89.99): 2 rows; only the refund is summed.
      name: "type is one of",
      filters: [{ field: "type", op: "oneOf", values: ["transfer", "refund"] }],
      count: 2,
      byCurrency: { EUR: "2:8999" },
    },
    {
      name: "currency is",
      filters: [{ field: "currency", op: "is", values: ["RON"] }],
      count: 48,
      byCurrency: { RON: "48:-48252" },
    },
    {
      // Absolute amount 100.00..200.00 in each row's own currency: 9 EUR (-71,654) and 16 RON (-220,933).
      name: "amount between (absolute, in the row's currency)",
      filters: [{ field: "amount", op: "between", values: ["100", "200"] }],
      count: 25,
      byCurrency: { EUR: "9:-71654", RON: "16:-220933" },
    },
    {
      // Exactly 87.50: the 2026-01-18 split expense "Weekend shop" (6400 + 2350 = 8750).
      name: "amount equals",
      filters: [{ field: "amount", op: "equals", values: ["87.50"] }],
      count: 1,
      byCurrency: { EUR: "1:-8750" },
    },
    {
      // RON rows over 100.00 RON: 37 rows, net +34,975 (income rows included).
      name: "amount more than, AND with currency",
      filters: [
        { field: "currency", op: "is", values: ["RON"] },
        { field: "amount", op: "moreThan", values: ["100"] },
      ],
      count: 37,
      byCurrency: { RON: "37:34975" },
    },
    {
      // Notes with "cash" in any case: 8 rows ("Invoice paid in cash" x8, all RON income), net +572,803.
      name: "note contains, case-insensitive",
      filters: [{ field: "note", op: "contains", values: ["CASH"] }],
      count: 8,
      byCurrency: { RON: "8:572803" },
    },
    {
      // Everything else: 207 = 215 - 8, a NULL note counts as not containing.
      name: "note does not contain",
      filters: [{ field: "note", op: "doesNotContain", values: ["cash"] }],
      count: 207,
      byCurrency: { EUR: "167:4039079", RON: "40:-621055" },
    },
    {
      // The Holiday tag is on 3 EUR expenses (2025-08-02 50.00, 2025-08-06 39.07, 2025-08-12 48.19):
      // net -(5,000 + 3,907 + 4,819) = -13,726.
      name: "tag has any of",
      filters: [{ field: "tag", op: "hasAny", values: [tag("Holiday")] }],
      count: 3,
      byCurrency: { EUR: "3:-13726" },
    },
    {
      // Holiday or Work: 5 tagged rows (5 transaction_tags rows, on 5 different transactions). Work adds
      // 2025-11-20 (89.99) and 2026-03-25 (53.81): -13,726 - 8,999 - 5,381 = -28,106.
      name: "tag has any of two tags",
      filters: [{ field: "tag", op: "hasAny", values: [tag("Holiday"), tag("Work")] }],
      count: 5,
      byCurrency: { EUR: "5:-28106" },
    },
    {
      // 215 - 3 = 212 rows without the Holiday tag.
      name: "tag has none of",
      filters: [{ field: "tag", op: "hasNone", values: [tag("Holiday")] }],
      count: 212,
      byCurrency: { EUR: "164:4052805", RON: "48:-48252" },
    },
    {
      // Payee names containing "super" (Supermarket Alfa / Beta, any case): 53 EUR expenses, -394,978.
      name: "payee contains",
      filters: [{ field: "payee", op: "contains", values: ["SUPER"] }],
      count: 53,
      byCurrency: { EUR: "53:-394978" },
    },
    {
      name: "payee is one of",
      filters: [{ field: "payee", op: "oneOf", values: [payee("Bistro Central")] }],
      count: 13,
      byCurrency: { EUR: "13:-58693" },
    },
    {
      // Groceries in EUR after 2026-01-01 (exclusive): 22 rows, -170,582. Three chips, ANDed.
      name: "three chips are ANDed",
      filters: [
        { field: "currency", op: "is", values: ["EUR"] },
        { field: "category", op: "oneOf", values: [category("Groceries")] },
        { field: "date", op: "after", values: ["2026-01-01"] },
      ],
      count: 22,
      byCurrency: { EUR: "22:-170582" },
    },
    {
      // Holiday-tagged rows are all EUR, so Holiday AND RON matches nothing.
      name: "disjoint chips match nothing",
      filters: [
        { field: "tag", op: "hasAny", values: [tag("Holiday")] },
        { field: "currency", op: "is", values: ["RON"] },
      ],
      count: 0,
      byCurrency: {},
    },
    {
      // Three rows are dated before 2024-09-02: the 2024-09-01 opening balances (2 EUR + 1 RON),
      // none of them summed, so every net is 0.
      name: "date before",
      filters: [{ field: "date", op: "before", values: ["2024-09-02"] }],
      count: 3,
      byCurrency: { EUR: "2:0", RON: "1:0" },
    },
    {
      // The split expense on 2026-09-12: 11.10 (770 + 340).
      name: "date is",
      filters: [{ field: "date", op: "is", values: ["2026-09-12"] }],
      count: 1,
      byCurrency: { EUR: "1:-1110" },
    },
    {
      // Quick search "gro" finds Groceries by category name (and its split legs): the same 80 rows.
      name: "quick search over category name",
      filters: [],
      search: "gro",
      count: 80,
      byCurrency: { EUR: "54:-403728", RON: "26:-513542" },
    },
    {
      // Quick search matches a note: "weekend" is the one note "Weekend shop".
      name: "quick search over note",
      filters: [],
      search: "weekend",
      count: 1,
      byCurrency: { EUR: "1:-8750" },
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const client = await fixtureClient();
      const got = await totalsOf(client, query(c.filters.map(filter), { search: c.search ?? "" }));
      expect(got.count).toBe(c.count);
      expect(got.rows).toBe(c.count);
      expect(got.byCurrency).toEqual(c.byCurrency);
    });
  }

  it("footer counts transfers and other unsummed rows apart from the sum", async () => {
    const client = await fixtureClient();
    const page = await loadTransactions(client, query([]));
    // 1 transfer and 3 opening balances (no balance adjustments): 211 of the 215 rows are in the sums.
    expect(page.totals.transfers).toBe(1);
    expect(page.totals.others).toBe(3);
  });
});

describe("transactions query: rows and sorting", () => {
  it("shows a transfer from its account side with a negative amount, and a split as one row", async () => {
    const client = await fixtureClient();
    const page = await loadTransactions(client, query([filter({ field: "type", op: "oneOf", values: ["transfer"] })]));
    expect(page.rows.length).toBe(1);
    const row = page.rows[0];
    expect(row?.accountName).toBe("Current account");
    expect(row?.toAccountName).toBe("Savings");
    expect(row?.signedMinor).toBe(-50000);
    const splits = await loadTransactions(client, query([filter({ field: "date", op: "is", values: ["2026-09-12"] })]));
    expect(splits.rows.length).toBe(1);
    expect(splits.rows[0]?.isSplit).toBe(true);
  });

  it("signs income and refunds positive and expenses negative", async () => {
    const client = await fixtureClient();
    const refunds = await loadTransactions(client, query([filter({ field: "type", op: "oneOf", values: ["refund"] })]));
    expect(refunds.rows[0]?.signedMinor).toBe(8999);
    expect(refunds.rows[0]?.categoryName).toBe("Household");
    const expense = await loadTransactions(client, query([filter({ field: "amount", op: "equals", values: ["87.5"] })]));
    expect(expense.rows[0]?.signedMinor).toBe(-8750);
  });

  it("lists a row's tags", async () => {
    const client = await fixtureClient();
    const page = await loadTransactions(client, query([filter({ field: "tag", op: "hasAny", values: [tag("Work")] })]));
    expect(page.rows.map((r) => r.tags.join(","))).toEqual(["Work", "Work"]);
  });

  async function firstRows(sort: SortChoice, limit: number): Promise<string> {
    const page = await loadTransactions(await fixtureClient(), query([], { sort, limit }));

    return page.rows.map((r) => `${r.date}|${r.payeeName ?? "-"}|${String(r.signedMinor)}`).join(" ; ");
  }

  it("sorts by date, newest first by default, and pages with a limit", async () => {
    // The latest dates are 2026-10-25, 2026-10-14 and 2026-10-11; the oldest is 2024-09-01.
    const newest = await firstRows(defaultSort, 3);
    expect(newest.startsWith("2026-10-25|")).toBe(true);
    const page = await loadTransactions(await fixtureClient(), query([], { limit: 200 }));
    expect(page.rows.length).toBe(200);
    expect(page.totals.count).toBe(215);
    const oldest = await loadTransactions(await fixtureClient(), query([], { sort: { key: "date", direction: "ascending" }, limit: 1 }));
    expect(oldest.rows[0]?.date).toBe("2024-09-01");
  });

  it("sorts by amount (signed) and by payee with empty payees last", async () => {
    const client = await fixtureClient();
    const low = await loadTransactions(client, query([], { sort: { key: "amount", direction: "ascending" }, limit: 1 }));
    expect(low.rows[0]?.signedMinor).toBe(-90000); // the largest expense, the Sep rent of 900.00
    const high = await loadTransactions(client, query([], { sort: { key: "amount", direction: "descending" }, limit: 1 }));
    expect(Number(high.rows[0]?.signedMinor)).toBeGreaterThan(0);
    for (const direction of ["ascending", "descending"] as const) {
      const page = await loadTransactions(client, query([], { sort: { key: "payee", direction }, limit: 215 }));
      const names = page.rows.map((r) => r.payeeName);
      const firstEmpty = names.indexOf(null);
      expect(names.slice(firstEmpty).every((n) => n === null)).toBe(true);
    }
  });
});

describe("transactions query: no value enters the SQL text", () => {
  const hostile = [`x' OR '1'='1`, `50% "off"; DROP TABLE transactions; --`, `a_b\\c`, `\u{1F600}'`];

  it("keeps every value out of the SQL, for every field", () => {
    for (const value of hostile) {
      const filters: Filter[] = [
        filter({ field: "note", op: "contains", values: [value] }),
        filter({ field: "note", op: "doesNotContain", values: [value] }),
        filter({ field: "payee", op: "contains", values: [value] }),
        filter({ field: "payee", op: "oneOf", values: [value] }),
        filter({ field: "account", op: "oneOf", values: [value] }),
        filter({ field: "category", op: "notOneOf", values: [value] }),
        filter({ field: "tag", op: "hasAny", values: [value] }),
      ];
      for (const built of [buildListQuery(query(filters, { search: value })), buildTotalsQuery(query(filters, { search: value }))]) {
        expect(built.sql.includes(value)).toBe(false);
        expect(built.sql.includes("DROP")).toBe(false);
        expect(built.sql.includes("OR '1'")).toBe(false);
        expect(built.params.includes(value)).toBe(true);
        // One placeholder per bound value, nothing else.
        expect((built.sql.match(/\?/g) ?? []).length).toBe(built.params.length);
      }
    }
  });

  it("rejects an operator or a value outside the closed lists", () => {
    expect(() => buildListQuery(query([filter({ field: "note", op: "oneOf", values: ["x"] })]))).toThrow("invalid filter");
    expect(() => buildListQuery(query([filter({ field: "type", op: "oneOf", values: ["expense; DROP TABLE x"] })]))).toThrow("invalid filter");
    expect(() => buildListQuery(query([filter({ field: "date", op: "is", values: ["2026-01-01' OR 1=1"] })]))).toThrow("invalid filter");
    expect(() => buildListQuery(query([filter({ field: "amount", op: "equals", values: ["1; DROP"] })]))).toThrow("invalid filter");
    expect(() => buildListQuery(query([filter({ field: "currency", op: "is", values: ["EUR' --"] })]))).toThrow("invalid filter");
    expect(() => buildListQuery(query([filter({ field: "account", op: "oneOf", values: [] })]))).toThrow("invalid filter");
  });

  it("escapes LIKE wildcards and the escape character", () => {
    expect(likePattern("50%_a\\")).toBe("%50\\%\\_a\\\\%");
  });

  it("matches quotes, % and _ literally against real rows", async () => {
    const content = structuredClone(mirror11.content);
    const target = content.tables.transactions.find((row) => row.note === "Weekend shop");
    const plain = content.tables.transactions.find((row) => row.note === "Birthday gift");
    if (target === undefined || plain === undefined) {
      throw new Error("fixture lost its notes");
    }
    target.note = `50% off 'sale'_x\\`;
    plain.note = `500 off sale-x/`;
    const client = new MirrorClient();
    try {
      await loadMirror(client, parseMirror(JSON.stringify(content), 1));
      const count = async (text: string, op: "contains" | "doesNotContain" = "contains"): Promise<number> =>
        (await loadTransactions(client, query([filter({ field: "note", op, values: [text] })]))).totals.count;
      expect(await count("%")).toBe(1); // a wildcard would match all 13 rows with notes
      expect(await count("50% off")).toBe(1);
      expect(await count("50_ off")).toBe(0); // "_" is not "any character"
      expect(await count("'sale'")).toBe(1);
      expect(await count("_x")).toBe(1);
      expect(await count("\\")).toBe(1);
      expect(await count("sale")).toBe(2);
      expect(await count("%", "doesNotContain")).toBe(214);
      const found = await loadTransactions(client, query([], { search: "50% off" }));
      expect(found.totals.count).toBe(1);
      expect((await loadTransactions(client, query([], { search: "_" }))).totals.count).toBe(1); // only the one note has "_"
      expect((await loadTransactions(client, query([], { search: "%" }))).totals.count).toBe(1);
    } finally {
      client.terminate();
    }
  });
});

describe("filters", () => {
  it("parses amounts exactly", () => {
    expect(parseAmount("12")).toBe(120000);
    expect(parseAmount("12,5")).toBe(125000);
    expect(parseAmount(" 0.0001 ")).toBe(1);
    expect(parseAmount("1.00001")).toBe(null);
    expect(parseAmount("-3")).toBe(null);
    expect(parseAmount("")).toBe(null);
  });

  it("checks that a filter is complete", () => {
    expect(isComplete({ field: "date", op: "between", values: ["2026-01-01"] })).toBe(false);
    expect(isComplete({ field: "date", op: "is", values: ["2026-02-30"] })).toBe(false);
    expect(isComplete({ field: "category", op: "uncategorized", values: [] })).toBe(true);
    expect(isComplete({ field: "payee", op: "contains", values: ["  "] })).toBe(false);
    expect(isComplete({ field: "type", op: "oneOf", values: ["expense", "income"] })).toBe(true);
    expect(isComplete({ field: "currency", op: "is", values: ["EUR", "RON"] })).toBe(false);
  });

  it("works out the date presets", () => {
    expect(presetRange("thisMonth", "2026-02-10")).toEqual(["2026-02-01", "2026-02-28"]);
    expect(presetRange("thisMonth", "2028-02-10")).toEqual(["2028-02-01", "2028-02-29"]);
    expect(presetRange("lastMonth", "2026-01-15")).toEqual(["2025-12-01", "2025-12-31"]);
    expect(presetRange("last3Months", "2026-02-10")).toEqual(["2025-12-01", "2026-02-28"]);
    expect(presetRange("last3Months", "2026-11-08")).toEqual(["2026-09-01", "2026-11-30"]);
    expect(presetRange("thisYear", "2026-11-08")).toEqual(["2026-01-01", "2026-12-31"]);
  });
});
