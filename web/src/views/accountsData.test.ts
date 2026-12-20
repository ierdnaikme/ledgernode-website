import { fixtureClient } from "../reports/fixture";
import { runReport } from "../reports/run";
import { describe, expect, it } from "../test/runner";
import { monthsBefore, rangeWindow, sparklinePoints } from "./AccountsView";
import {
  accountGroupOrder,
  accountHistories,
  accountLastDates,
  type AccountRow,
  assetsAndDebts,
  daysBefore,
  groupAccounts,
  inOutOf,
  lineDays,
  loadAccountsPage,
  positiveByType,
} from "./accountsData";

const row = (id: string, type: AccountRow["type"], balance: bigint): AccountRow => ({ id, name: id, type, balanceMinor: balance });

describe("account groups", () => {
  it("follow the page's order and leave out empty groups", () => {
    const groups = groupAccounts([
      row("loan", "loan", -900n),
      row("wallet", "cash", 20n),
      row("current", "checking", 500n),
      row("other", "other", 1n),
      row("joint", "checking", 300n),
      row("card", "credit_card", -50n),
    ]);
    expect(groups.map((group) => group.type)).toEqual(["checking", "cash", "credit_card", "loan", "other"]);
    expect(groups[0]!.accounts.map((a) => a.id)).toEqual(["current", "joint"]);
    expect(groups[0]!.subtotalMinor).toBe(800n);
    expect(groupAccounts([])).toEqual([]);
    expect(accountGroupOrder).toEqual(["checking", "savings", "cash", "credit_card", "loan", "property", "other"]);
  });

  it("split assets from debts and sum positive balances by type", () => {
    const accounts = [row("a", "checking", 500n), row("b", "savings", 1_000n), row("c", "credit_card", -50n), row("d", "checking", 0n), row("e", "checking", 100n)];
    expect(assetsAndDebts(accounts)).toEqual({ assetsMinor: 1_600n, debtsMinor: -50n });
    expect(positiveByType(accounts)).toEqual([
      { type: "savings", balanceMinor: 1_000n },
      { type: "checking", balanceMinor: 600n },
    ]);
  });

  it("count a card's payments in and charges out, and income and spending for the rest", () => {
    const stats = { incomeMinor: 10, spendingMinor: 20, chargeMinor: 30, paymentMinor: 40 };
    expect(inOutOf("checking", stats)).toEqual({ inMinor: 10n, outMinor: 20n });
    expect(inOutOf("credit_card", stats)).toEqual({ inMinor: 40n, outMinor: 30n });
    expect(inOutOf("loan", stats)).toEqual({ inMinor: 40n, outMinor: 30n });
  });

  it("move dates back as strings", () => {
    expect(daysBefore("2026-03-01", 1)).toBe("2026-02-28");
    expect(daysBefore("2026-01-10", 90)).toBe("2025-10-12");
    expect(daysBefore("2028-03-01", 1)).toBe("2028-02-29");
  });
});

describe("account history (RD7)", () => {
  it("ends at each account's accountBalances balance, for every account and currency", async () => {
    const client = await fixtureClient();
    const balances = await runReport(client, "accountBalances", { includeArchived: true });
    let checked = 0;
    for (const currency of new Set(balances.map((a) => a.currency))) {
      const accounts = balances.filter((a) => a.currency === currency);
      for (const startDate of ["1990-01-01", "2026-01-15"]) {
        const histories = await accountHistories(
          client,
          accounts.map((a) => a.id),
          { currency, startDate, endDate: "2099-12-31", includeArchived: true },
        );
        for (const account of accounts) {
          const points = histories.get(account.id)!;
          expect(points[0]!.date).toBe(startDate);
          expect(points[points.length - 1]!.date).toBe("2099-12-31");
          expect(points[points.length - 1]!.balanceMinor).toBe(BigInt(account.balanceMinor));
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(4);
  });

  it("sums, over the open accounts, to netWorthHistory on every day it changes", async () => {
    const client = await fixtureClient();
    const open = (await runReport(client, "accountBalances", { includeArchived: false })).filter((a) => a.currency === "EUR");
    const window = { currency: "EUR", startDate: "2025-12-31", endDate: "2026-10-31" };
    const [histories, total] = await Promise.all([
      accountHistories(
        client,
        open.map((a) => a.id),
        { ...window, includeArchived: false },
      ),
      runReport(client, "netWorthHistory", { ...window, includeArchived: false }),
    ]);
    const at = (points: readonly { date: string; balanceMinor: bigint }[], date: string): bigint => {
      let value = 0n;
      for (const point of points) {
        if (point.date <= date) {
          value = point.balanceMinor;
        }
      }

      return value;
    };
    expect(total.length).toBeGreaterThan(2);
    for (const point of total) {
      const sum = open.reduce((acc, account) => acc + at(histories.get(account.id)!, point.localDate), 0n);
      expect(sum).toBe(BigInt(point.balanceMinor));
    }
  });

  it("knows each account's latest transaction date", async () => {
    const client = await fixtureClient();
    const dates = await accountLastDates(client, "EUR", true);
    expect(dates.size).toBeGreaterThan(0);
    for (const date of dates.values()) {
      expect(/^\d{4}-\d{2}-\d{2}$/.test(date)).toBe(true);
    }
  });
});

describe("the Accounts page data", () => {
  it("groups the fixture's EUR accounts and totals them to the net worth", async () => {
    const client = await fixtureClient();
    const page = await loadAccountsPage(client, "EUR", "2026-10-31");
    const open = (await runReport(client, "accountBalances", { includeArchived: false })).filter((a) => a.currency === "EUR");
    expect(page.netWorthMinor).toBe(open.reduce((sum, a) => sum + BigInt(a.balanceMinor), 0n));
    expect(page.netWorthMinor).toBe(4_964_079n);
    expect(page.groups.flatMap((group) => group.accounts.map((a) => a.id)).sort()).toEqual(open.map((a) => a.id).sort());
    for (const account of page.groups.flatMap((group) => group.accounts)) {
      expect(account.line[0]!.date).toBe(daysBefore("2026-10-31", lineDays));
      expect(account.line[account.line.length - 1]!.balanceMinor).toBe(account.balanceMinor);
      expect(account.lastDate !== null).toBe(true);
    }
    const order = page.groups.map((group) => accountGroupOrder.indexOf(group.type as (typeof accountGroupOrder)[number]));
    expect(order.every((value, i) => i === 0 || value > order[i - 1]!)).toBe(true);
  });
});

describe("the net worth range (RD12)", () => {
  const bounds = { first: "2024-11-03", last: "2026-10-25" };

  it("ends today, or at a later last transaction, and starts the range's length before", () => {
    expect(rangeWindow("1y", bounds, "2026-12-11")).toEqual({ startDate: "2025-12-11", endDate: "2026-12-11" });
    expect(rangeWindow("3m", bounds, "2026-12-11")).toEqual({ startDate: "2026-09-11", endDate: "2026-12-11" });
    expect(rangeWindow("1m", bounds, "2026-10-01")).toEqual({ startDate: "2026-09-25", endDate: "2026-10-25" });
    expect(rangeWindow("all", bounds, "2026-12-11")).toEqual({ startDate: "2024-11-03", endDate: "2026-12-11" });
  });

  it("never starts before the first transaction, and always before the end", () => {
    expect(rangeWindow("1y", { first: "2026-06-01", last: "2026-10-25" }, "2026-12-11").startDate).toBe("2026-06-01");
    expect(rangeWindow("all", { first: "2026-12-11", last: "2026-12-11" }, "2026-12-11")).toEqual({ startDate: "2026-12-10", endDate: "2026-12-11" });
  });

  it("moves back calendar months, clamping the day", () => {
    expect(monthsBefore("2026-03-31", 1)).toBe("2026-02-28");
    expect(monthsBefore("2026-01-15", 12)).toBe("2025-01-15");
  });
});

describe("the 90-day line", () => {
  it("steps from balance to balance, lowest at the bottom, across the whole width", () => {
    const points = sparklinePoints(
      [
        { date: "2026-01-01", balanceMinor: 100n },
        { date: "2026-01-11", balanceMinor: 300n },
        { date: "2026-01-21", balanceMinor: 300n },
      ],
      20,
      100,
      28,
    );
    expect(points).toBe("0.00,27.00 50.00,27.00 50.00,1.00 100.00,1.00 100.00,1.00");
  });

  it("draws a flat balance in the middle", () => {
    expect(sparklinePoints([{ date: "2026-01-01", balanceMinor: 5n }, { date: "2026-03-31", balanceMinor: 5n }], 89)).toBe("0.00,14.00 100.00,14.00 100.00,14.00");
    expect(sparklinePoints([], 90)).toBe("");
  });
});
