import { fixtureClient } from "../reports/fixture";
import { runReport } from "../reports/run";
import { describe, expect, it } from "../test/runner";
import {
  dayBefore,
  filterPayees,
  keepPayee,
  loadPayeeMonths,
  loadPayeesPage,
  markPayees,
  monthCount,
  type PayeeMonth,
  payeeWindow,
  previousWindow,
  shareFraction,
  shiftDate,
  sortPayees,
  usualCategories,
  wholeMonthsBefore,
} from "./payeesData";

// The fixture ends in October 2026: a fixed `today` after it.
const today = "2026-12-11";

describe("shareFraction", () => {
  it("computes the ratio clamped to [0, 1] and returns 0 for non-positive totals", () => {
    expect(shareFraction(250, 1000)).toBe(0.25);
    expect(shareFraction(1200, 1000)).toBe(1);
    expect(shareFraction(-100, 1000)).toBe(0);
    expect(shareFraction(100, 0)).toBe(0);
    expect(shareFraction(100, -500)).toBe(0);
  });
});

describe("filterPayees", () => {
  const rows = [
    { payeeID: "1", name: "Supermarket Alfa" },
    { payeeID: "2", name: "Boulangerie Saint-Éloi (à emporter)" },
    { payeeID: "3", name: "Cafe Luna" },
  ];

  it("matches case- and diacritic-insensitively via ledgerFold", () => {
    expect(filterPayees(rows, "eloi").map((r) => r.payeeID)).toEqual(["2"]);
    expect(filterPayees(rows, "  CAFÉ ").map((r) => r.payeeID)).toEqual(["3"]);
    expect(filterPayees(rows, "ALFA").map((r) => r.payeeID)).toEqual(["1"]);
  });

  it("returns all rows for blank queries and an empty array on no match", () => {
    expect(filterPayees(rows, "")).toEqual(rows);
    expect(filterPayees(rows, "   ")).toEqual(rows);
    expect(filterPayees(rows, "nonexistent")).toEqual([]);
  });
});

describe("payeeWindow", () => {
  const sep = { startDate: "2026-09-01", endDateExclusive: "2026-10-01" };

  it("ends the day after today when today falls inside the window", () => {
    expect(payeeWindow(sep, "2026-09-15")).toEqual({ startDate: "2026-09-01", endDateExclusive: "2026-09-16" });
    expect(payeeWindow(sep, "2026-09-01")).toEqual({ startDate: "2026-09-01", endDateExclusive: "2026-09-02" });
    expect(payeeWindow(sep, "2026-09-30")).toEqual({ startDate: "2026-09-01", endDateExclusive: "2026-10-01" });
    expect(payeeWindow({ startDate: "2025-12-01", endDateExclusive: "2026-01-01" }, "2025-12-31")).toEqual({
      startDate: "2025-12-01",
      endDateExclusive: "2026-01-01",
    });
  });

  it("keeps the window whole when today is before or after it", () => {
    // Past window (today is on or after endDateExclusive).
    expect(payeeWindow(sep, "2026-10-01")).toEqual(sep);
    expect(payeeWindow(sep, "2026-12-09")).toEqual(sep);
    // Future window (today is before startDate).
    expect(payeeWindow(sep, "2026-08-31")).toEqual(sep);
  });
});

describe("sortPayees", () => {
  const rows = [
    { payeeID: "c", name: "Zebra Shop", netSpendingMinor: 9000, transactionCount: 1 },
    { payeeID: "a", name: "élan", netSpendingMinor: 5000, transactionCount: 3 },
    { payeeID: "b", name: "Alfa", netSpendingMinor: 4000, transactionCount: 3n },
    { payeeID: "d", name: "Alfa", netSpendingMinor: 4000, transactionCount: 3 },
  ];

  it("keeps the report's order for amount", () => {
    expect(sortPayees(rows, "amount")).toBe(rows);
  });

  it("orders by payments, then amount, then id", () => {
    expect(sortPayees(rows, "payments").map((r) => r.payeeID)).toEqual(["a", "b", "d", "c"]);
  });

  it("orders by the rise against the previous period, a payee new to it rising from zero", () => {
    const previous = new Map([
      ["c", 9500n], // −500
      ["a", 1000n], // +4000
      ["b", 4000n], // 0
    ]);
    // d has no previous spending: +4000, tied with a and after it by id.
    expect(sortPayees(rows, "change", previous).map((r) => r.payeeID)).toEqual(["a", "d", "b", "c"]);
  });

  it("orders by folded name, then id, and leaves the input alone", () => {
    expect(sortPayees(rows, "name").map((r) => r.payeeID)).toEqual(["b", "d", "a", "c"]);
    expect(rows.map((r) => r.payeeID)).toEqual(["c", "a", "b", "d"]);
  });
});

describe("the previous period and the whole months (R19)", () => {
  it("moves dates by months as strings, clamping the day", () => {
    expect(shiftDate("2026-03-31", -1)).toBe("2026-02-28");
    expect(shiftDate("2026-01-15", -1)).toBe("2025-12-15");
    expect(shiftDate("2026-11-01", -12)).toBe("2025-11-01");
    expect(dayBefore("2026-03-01")).toBe("2026-02-28");
    expect(dayBefore("2026-01-01")).toBe("2025-12-31");
    expect(dayBefore("2026-12-12")).toBe("2026-12-11");
    expect(monthCount("2025-11", "2026-10")).toBe(12);
    expect(monthCount("2026-09", "2026-09")).toBe(1);
  });

  it("compares a period with the one of the same length before it", () => {
    expect(previousWindow({ startDate: "2026-09-01", endDateExclusive: "2026-10-01" }, 1)).toEqual({ startDate: "2026-08-01", endDateExclusive: "2026-09-01" });
    expect(previousWindow({ startDate: "2025-11-01", endDateExclusive: "2026-11-01" }, 12)).toEqual({ startDate: "2024-11-01", endDateExclusive: "2025-11-01" });
    // A month in progress compares with the same days of the month before.
    expect(previousWindow({ startDate: "2026-12-01", endDateExclusive: "2026-12-12" }, 1)).toEqual({ startDate: "2026-11-01", endDateExclusive: "2026-11-12" });
  });

  it("takes the three whole months before the period's end", () => {
    expect(wholeMonthsBefore("2026-10-01", 3)).toEqual(["2026-07", "2026-08", "2026-09"]);
    // In progress (up to Dec 11): December is not whole yet.
    expect(wholeMonthsBefore("2026-12-12", 3)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(wholeMonthsBefore("2026-02-01", 3)).toEqual(["2025-11", "2025-12", "2026-01"]);
  });
});

describe("markPayees (RD9, R19)", () => {
  const row = (payeeID: string, month: string, net: bigint): PayeeMonth => ({ payeeID, month, netSpendingMinor: net });
  const months = [
    row("every", "2026-07", 100n),
    row("every", "2026-08", 100n),
    row("every", "2026-09", 100n),
    row("gap", "2026-07", 100n),
    row("gap", "2026-09", 100n),
    row("refunded", "2026-07", 100n),
    row("refunded", "2026-08", -100n),
    row("refunded", "2026-09", 100n),
    row("fresh", "2026-09", 100n),
    row("old", "2025-08", 100n), // 13 months before September: outside the lookback
    row("old", "2026-09", 100n),
    row("back", "2025-09", 100n), // 12 months before: inside it
    row("back", "2026-09", 100n),
  ];
  const marks = markPayees(months, "2026-09", "2026-10-01");

  it("keeps payees with net spending in each of the three whole months", () => {
    expect([...marks.everyMonth]).toEqual(["every"]);
  });

  it("marks payees with nothing in the twelve months before the period as new", () => {
    expect([...marks.isNew].sort()).toEqual(["fresh", "old"]);
  });

  it("filters by mark", () => {
    expect(keepPayee("all", "gap", marks)).toBe(true);
    expect(keepPayee("everyMonth", "gap", marks)).toBe(false);
    expect(keepPayee("everyMonth", "every", marks)).toBe(true);
    expect(keepPayee("new", "fresh", marks)).toBe(true);
    expect(keepPayee("new", "every", marks)).toBe(false);
  });
});

describe("usualCategories", () => {
  const row = (payeeID: string, categoryID: string, name: string, net: bigint) => ({ payeeID, categoryID, name, netSpendingMinor: net });

  it("picks the largest net spending, the smaller category id on a tie, and skips refunds-only payees", () => {
    const usual = usualCategories([
      row("p1", "c2", "Groceries", 500n),
      row("p1", "c1", "Household", 700n),
      row("p2", "c9", "Books", 300n),
      row("p2", "c3", "Gifts", 300n),
      row("p3", "c1", "Household", -200n),
    ]);
    expect([...usual]).toEqual([
      ["p1", "Household"],
      ["p2", "Gifts"],
    ]);
  });
});

describe("loadPayeesPage on the fixture", () => {
  const sep = { startDate: "2026-09-01", endDateExclusive: "2026-10-01", fromMonth: "2026-09", toMonth: "2026-09" };
  const namesOf = (page: Awaited<ReturnType<typeof loadPayeesPage>>, ids: ReadonlySet<string>): string[] =>
    page.snapshot.rows.filter((r) => ids.has(r.payeeID)).map((r) => r.name).sort();

  it("applies the three-month rule: Cafe Luna, paid every other month, is not paid every month", async () => {
    const page = await loadPayeesPage(await fixtureClient(), "EUR", sep, today);
    expect(namesOf(page, page.marks.everyMonth)).toEqual(["Casa Landlord", "City Transit", "Supermarket Alfa", "Supermarket Beta"]);
    expect(page.snapshot.rows.some((r) => r.name === "Cafe Luna")).toBe(true);
    expect(namesOf(page, page.marks.isNew)).toEqual([]);
  });

  it("names each payee's usual category: Supermarket Alfa's split leaves Groceries the largest", async () => {
    const page = await loadPayeesPage(await fixtureClient(), "EUR", sep, today);
    const usual = page.snapshot.rows.map((r) => `${r.name}: ${page.usual.get(r.payeeID) ?? "-"}`);
    expect(usual).toEqual([
      "Casa Landlord: Rent and utilities",
      "Supermarket Alfa: Groceries",
      "City Transit: Transport",
      "Supermarket Beta: Groceries",
      "Cafe Luna: Dining out",
    ]);
  });

  it("marks a payee first seen in the period as new", async () => {
    const jan = { startDate: "2026-01-01", endDateExclusive: "2026-02-01", fromMonth: "2026-01", toMonth: "2026-01" };
    const page = await loadPayeesPage(await fixtureClient(), "EUR", jan, today);
    expect(namesOf(page, page.marks.isNew)).toEqual(["Hypermarket Delta"]);
  });

  it("loads the previous month for the change chip", async () => {
    const client = await fixtureClient();
    const page = await loadPayeesPage(client, "EUR", sep, today);
    expect(page.previousWindow).toEqual({ startDate: "2026-08-01", endDateExclusive: "2026-09-01" });
    const august = await runReport(client, "payeeSpending", { currency: "EUR", ...page.previousWindow });
    expect([...page.previous.entries()]).toEqual(august.rows.map((r) => [r.payeeID, BigInt(r.netSpendingMinor)]));
  });

  it("splits payeeSpending by month exactly (property, every fixture month and Last 12 months)", async () => {
    const client = await fixtureClient();
    const windows = [
      ...["2025-11", "2026-01", "2026-04", "2026-09", "2026-10"].map((m) => ({ startDate: `${m}-01`, endDateExclusive: shiftDate(`${m}-01`, 1) })),
      { startDate: "2025-11-01", endDateExclusive: "2026-11-01" },
    ];
    for (const currency of ["EUR", "RON"]) {
      for (const window of windows) {
        const [snapshot, months] = await Promise.all([runReport(client, "payeeSpending", { currency, ...window }), loadPayeeMonths(client, currency, window)]);
        const sums = new Map<string, bigint>();
        for (const m of months) {
          sums.set(m.payeeID, (sums.get(m.payeeID) ?? 0n) + m.netSpendingMinor);
        }
        // payeeSpending keeps positive payees only.
        const positive = [...sums].filter(([, net]) => net > 0n).sort(([a], [b]) => (a < b ? -1 : 1));
        const fromReport = snapshot.rows.map((r) => [r.payeeID, BigInt(r.netSpendingMinor)] as const).sort(([a], [b]) => (a < b ? -1 : 1));
        expect(positive).toEqual(fromReport);
      }
    }
  });
});
