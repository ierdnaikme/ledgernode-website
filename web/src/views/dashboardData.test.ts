import { fixtureClient } from "../reports/fixture";
import { runReport } from "../reports/run";
import { describe, expect, it } from "../test/runner";
import {
  accountsPreview,
  addMonths,
  averageMonths,
  chooseMonth,
  cumulativeByDay,
  dailySpending,
  daysIn,
  incomeByCategory,
  loadDashboard,
  monthWindow,
  recentLimit,
  topLimit,
  versusAverage,
} from "./dashboardData";

// The fixture ends in October 2026: a fixed `today` after it.
const today = "2026-12-11";

describe("the Dashboard month (RD13)", () => {
  it("moves months as strings", () => {
    expect(addMonths("2026-01", -1)).toBe("2025-12");
    expect(addMonths("2025-12", 1)).toBe("2026-01");
    expect(addMonths("2026-03", -14)).toBe("2025-01");
    expect(daysIn("2026-02")).toBe(28);
    expect(daysIn("2028-02")).toBe(29);
    expect(daysIn("2026-12")).toBe(31);
  });

  it("shows today's month when it has data, else the latest month before it", () => {
    const months = ["2026-12", "2026-10", "2026-09"];
    expect(chooseMonth(months, today)).toEqual({ month: "2026-12", fallback: false, current: true, months });
    const older = ["2026-10", "2026-09"];
    expect(chooseMonth(older, today)).toEqual({ month: "2026-10", fallback: true, current: false, months: older });
    // A future-dated month is not "the latest month with data" while an earlier one exists.
    const future = ["2027-02", "2026-09"];
    expect(chooseMonth(future, today)?.month).toBe("2026-09");
    expect(chooseMonth(["2027-02", "2027-01"], today)?.month).toBe("2027-01");
    expect(chooseMonth([], today)).toBe(null);
  });

  it("takes a requested month with data from the stepper, and ignores one without", () => {
    const months = ["2026-10", "2026-09"];
    expect(chooseMonth(months, today, "2026-09")).toEqual({ month: "2026-09", fallback: false, current: false, months });
    expect(chooseMonth(months, today, "2026-07")?.month).toBe("2026-10");
  });

  it("covers the whole month, or up to today in today's month", () => {
    expect(monthWindow({ month: "2026-10", current: false }, today)).toEqual({ startDate: "2026-10-01", endDateExclusive: "2026-11-01", lastDay: 31 });
    expect(monthWindow({ month: "2026-12", current: true }, today)).toEqual({ startDate: "2026-12-01", endDateExclusive: "2026-12-12", lastDay: 11 });
    expect(monthWindow({ month: "2026-12", current: true }, "2026-12-31")).toEqual({ startDate: "2026-12-01", endDateExclusive: "2027-01-01", lastDay: 31 });
  });

  it("falls back to October 2026 on the fixture", async () => {
    const client = await fixtureClient();
    const dashboard = await loadDashboard(client, "EUR", today);
    expect(dashboard?.choice.month).toBe("2026-10");
    expect(dashboard?.choice.fallback).toBe(true);
    expect(dashboard?.choice.current).toBe(false);
    expect(await loadDashboard(client, "XXX", today)).toBe(null);
  });
});

describe("daily spending (RD7)", () => {
  it("ends at spendingTotal for every month of the fixture, in every currency", async () => {
    const client = await fixtureClient();
    let checked = 0;
    for (const currency of await runReport(client, "currencies", {})) {
      for (const month of await runReport(client, "transactionMonths", { currency })) {
        const window = { currency, startDate: `${month}-01`, endDateExclusive: `${addMonths(month, 1)}-01` };
        const [days, total] = await Promise.all([dailySpending(client, window), runReport(client, "spendingTotal", window)]);
        const line = cumulativeByDay(days, month, daysIn(month));
        expect(line.length).toBe(daysIn(month));
        expect(line[line.length - 1]).toBe(BigInt(total));
        expect(days.every((d) => d.date.startsWith(month))).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(10);
  });

  it("runs the line day by day and keeps days without spending flat", () => {
    const line = cumulativeByDay(
      [
        { date: "2026-10-02", spendingMinor: 500n },
        { date: "2026-10-04", spendingMinor: -100n },
      ],
      "2026-10",
      5,
    );
    expect(line).toEqual([0n, 500n, 500n, 400n, 400n]);
  });

  it("puts each income source in incomeTotal for every month of the fixture", async () => {
    const client = await fixtureClient();
    for (const month of await runReport(client, "transactionMonths", { currency: "EUR" })) {
      const window = { currency: "EUR", startDate: `${month}-01`, endDateExclusive: `${addMonths(month, 1)}-01` };
      const [sources, total] = await Promise.all([incomeByCategory(client, window), runReport(client, "incomeTotal", window)]);
      expect(sources.reduce((sum, source) => sum + source.incomeMinor, 0n)).toBe(BigInt(total));
    }
  });
});

describe("the top categories against their average", () => {
  it("say as usual within ±5%, else the change, and new without history", () => {
    expect(versusAverage({ spentMinor: 10_500n, averageMinor: 10_000n }).kind).toBe("usual");
    expect(versusAverage({ spentMinor: 9_500n, averageMinor: 10_000n }).kind).toBe("usual");
    expect(versusAverage({ spentMinor: 10_501n, averageMinor: 10_000n }).kind).toBe("up");
    expect(versusAverage({ spentMinor: 9_499n, averageMinor: 10_000n }).kind).toBe("down");
    expect(versusAverage({ spentMinor: 5_000n, averageMinor: null }).kind).toBe("new");
  });

  it("average the months with data among the six before", async () => {
    const client = await fixtureClient();
    const dashboard = (await loadDashboard(client, "EUR", today))!;
    const months = dashboard.choice.months.filter((m) => m >= addMonths("2026-10", -averageMonths) && m < "2026-10");
    const before = await runReport(client, "categoryActivity", { currency: "EUR", startDate: `${addMonths("2026-10", -averageMonths)}-01`, endDateExclusive: "2026-10-01" });
    expect(dashboard.topCategories.length).toBeGreaterThan(0);
    expect(dashboard.topCategories.length <= topLimit).toBe(true);
    for (const category of dashboard.topCategories) {
      const row = before.find((r) => r.categoryID === category.categoryID);
      if (row === undefined) {
        expect(category.averageMinor).toBe(null);
      } else {
        // Rounded half away from zero, so within half a minor unit per month of the exact average.
        const exact = Number(row.netSpendingMinor) / months.length;
        expect(Math.abs(Number(category.averageMinor) - exact) <= 0.5).toBe(true);
      }
    }
    // Largest first.
    const spent = dashboard.topCategories.map((c) => c.spentMinor);
    expect(spent.every((value, i) => i === 0 || value <= spent[i - 1]!)).toBe(true);
  });
});

describe("the Dashboard's figures and lists", () => {
  it("tie to the reports for the shown month", async () => {
    const client = await fixtureClient();
    const dashboard = (await loadDashboard(client, "EUR", today))!;
    const window = { currency: "EUR", startDate: "2026-10-01", endDateExclusive: "2026-11-01" };
    const [spent, income, september] = await Promise.all([
      runReport(client, "spendingTotal", window),
      runReport(client, "incomeTotal", window),
      runReport(client, "spendingTotal", { currency: "EUR", startDate: "2026-09-01", endDateExclusive: "2026-10-01" }),
    ]);
    const { figures } = dashboard;
    expect(figures.spentMinor).toBe(BigInt(spent));
    expect(figures.incomeMinor).toBe(BigInt(income));
    expect(figures.leftOverMinor).toBe(BigInt(income) - BigInt(spent));
    // October is complete, so "the same day last month" is all of September (30 days).
    expect(figures.spentSameDayLastMonthMinor).toBe(BigInt(september));
    expect(figures.spentLastMonthMinor).toBe(BigInt(september));
    expect(dashboard.spendingByDay[dashboard.spendingByDay.length - 1]).toBe(BigInt(spent));
    expect(dashboard.previousByDay.length).toBe(30);
    expect(dashboard.previousByDay[29]).toBe(BigInt(september));
    if (figures.incomeMinor > 0n) {
      expect(figures.largestSource !== null).toBe(true);
      expect(figures.incomeCount).toBeGreaterThan(0);
    }
  });

  it("end net worth at the accounts' balances, and lists at most five accounts and six transactions", async () => {
    const client = await fixtureClient();
    const dashboard = (await loadDashboard(client, "EUR", today))!;
    const balances = (await runReport(client, "accountBalances", { includeArchived: false })).filter((a) => a.currency === "EUR");
    // Nothing in the fixture is dated after October, so October's end is today's net worth.
    expect(dashboard.figures.netWorthMinor).toBe(balances.reduce((sum, a) => sum + BigInt(a.balanceMinor), 0n));
    expect(dashboard.accounts.length).toBe(Math.min(topLimit, balances.length));
    expect(dashboard.moreAccounts).toBe(Math.max(0, balances.length - topLimit));
    expect(dashboard.recent.length).toBe(recentLimit);
    const dates = dashboard.recent.map((row) => row.date);
    expect(dates.every((date, i) => i === 0 || date <= dates[i - 1]!)).toBe(true);
    expect(dashboard.recent.every((row) => row.currency === "EUR")).toBe(true);
    expect(dashboard.topPayees.length <= topLimit).toBe(true);
  });

  it("orders the accounts preview by absolute balance", () => {
    const account = (id: string, balance: bigint) => ({ id, name: id, type: "checking", balanceMinor: balance });
    const preview = accountsPreview([account("a", 10n), account("b", -500n), account("c", 300n), account("d", 1n), account("e", 2n), account("f", 3n)]);
    expect(preview.shown.map((a) => a.id)).toEqual(["b", "c", "a", "f", "e"]);
    expect(preview.more).toBe(1);
  });
});
