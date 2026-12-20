// Property, view and helper assertions that Phase 0 kept in prototype/reports/*.test.ts, ported to
// run on mirror-1.1.json through the new loader, so that deleting prototype/ (M10) loses no
// coverage. The values behind the other assertions are the report vectors (vectors.test.ts).
//
// Rows of the M4 mapping table in spec/vectors/README.md (section "Report cases") that this file
// covers, by Phase 0 file and `it` title (all of them marked property, view or helper there, or
// said to be kept as a browser test):
//   categoryTransactions.test.ts
//     "each category's rows sum to its categoryActivity net, in every window and currency"
//       (property, three rows: the sum, the row count, the (date, id) order)
//   incomeSpending.test.ts
//     "EUR: the plotted monthly series sum to incomeTotal and spendingTotal"
//       (property rows: the series sums and each month's net; plus the shape row)
//     "RON: totals, and a negative net" (property: the series sums)
//     "no data for a currency gives null" (view code)
//   moneyFlow.test.ts
//     "${currency}: in-flow equals out-flow, ..., in every month of ${year}" (property, 6 tests)
//     "${currency}: in-flow equals out-flow, ..., over the whole range" (property, 2 tests)
//     "${currency}: Categories and Money flow colour categories in the Spending view's series
//       order" (view, 2 tests)
//     the five loadMoneyFlow value tests (the choice of sink and source is view code)
//     "no data gives null" (view code)
//   products.test.ts
//     the loadProducts assertions of "limit cuts the list; ..." and "a window without the receipt
//       date, ..." (view code: the loader requests every row and maps no rows to null)
//   reports.test.ts
//     "finds fractions at any depth and ignores integers and bigints" (helper)
//     "has at least one report" (property)
//     "${name} has sample params and returns no fractional number" (property, one test per report)
//     "has equal debit and credit per currency" (the vector case ledger-integrity holds the values)
//   spending.test.ts
//     "month helpers" (helper)
//     "EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative"
//       (property and view rows)
//     "RON: the plotted series sum to spendingTotal, quiet months are 0" (property)
//     "no data for a currency gives null" (view code)
//   trend.test.ts
//     "returns one row per category entry": the ordering by month (property)
//   ledger.test.ts
//     "starting on the opening day includes ...": the last point equals the summed balances (relation)
//
// Nothing here depends on code that lives only in prototype/: the views, the report registry and the
// helpers are all under web/src/.
import { describe, expect, it } from "../test/runner";
import { loadCategoryBreakdown, loadCategoryComparison, loadCategoryDetail, loadCategoryName, loadCategoryPayees, monthSpan } from "../views/categoriesData";
import { incomeSpendingFigures, incomeSpendingRows, incomeSpendingWindow, loadIncomeAndSpending } from "../views/incomeSpendingData";
import { loadFlowPayees, loadMoneyFlow, perHundred } from "../views/moneyFlowData";
import { loadProducts } from "../views/productsData";
import { heatMix, trendPoints } from "../views/HeatTable";
import { heatTableData, loadMonthlySpending, monthBreakdown, monthRange, monthTotals, nextMonthStart, rangeWindow, spendingFigures, spendingRangeOf } from "../views/spendingData";
import { registry, type ReportName } from "./registry";
import { runReport } from "./run";
import { fixtureClient, fixtureClient14WithReportingDates } from "./fixture";

{
  // The data behind the income against spending chart. Expected totals come from prototype/
  // backupfixture/testdata/snapshot.json by a throwaway script that does not use the report SQL:
  // income transactions add `amountMinor`; spending is expense minus refund (see spending.test.ts).
  //   EUR: income 6,935,000 (27 transactions), spending 2,895,921, net 4,039,079
  //   RON: income   572,803 (8 transactions),  spending   621,055, net   -48,252

  function sum(values: readonly (number | bigint)[]): bigint {
    return values.reduce<bigint>((total, value) => total + BigInt(value), 0n);
  }

  describe("income against spending data on mirror-1.1.json", () => {
    it("EUR: the plotted monthly series sum to incomeTotal and spendingTotal", async () => {
      const data = await loadIncomeAndSpending(await fixtureClient(), "EUR");
      expect(data === null).toBe(false);
      if (data === null) {
        return;
      }
      expect(data.months.length).toBe(26);
      expect(data.income.length).toBe(26);
      expect(data.spending.length).toBe(26);
      expect(data.net.length).toBe(26);
      expect(data.incomeTotalMinor).toBe(6935000);
      expect(data.spendingTotalMinor).toBe(2895921);
      expect(data.netTotalMinor).toBe(4039079);
      expect(sum(data.income)).toBe(6935000n);
      expect(sum(data.spending)).toBe(2895921n);
      expect(sum(data.net)).toBe(4039079n);
      // Each month's net is that month's income minus its spending.
      for (let i = 0; i < data.months.length; i++) {
        expect(BigInt(data.net[i] ?? 0)).toBe(BigInt(data.income[i] ?? 0) - BigInt(data.spending[i] ?? 0));
      }
    });

    it("RON: totals, and a negative net", async () => {
      const data = await loadIncomeAndSpending(await fixtureClient(), "RON");
      expect(data === null).toBe(false);
      if (data === null) {
        return;
      }
      expect(data.incomeTotalMinor).toBe(572803);
      expect(data.spendingTotalMinor).toBe(621055);
      expect(data.netTotalMinor).toBe(-48252);
      expect(sum(data.income)).toBe(572803n);
      expect(sum(data.spending)).toBe(621055n);
    });

    it("no data for a currency gives null", async () => {
      expect(await loadIncomeAndSpending(await fixtureClient(), "USD")).toBe(null);
    });

    it("R25: each range matches incomeTotal and spendingTotal (property)", async () => {
      for (const currency of ["EUR", "RON"]) {
        const client = await fixtureClient();
        const data = await loadIncomeAndSpending(client, currency);
        if (data === null) {
          throw new Error(`no income/spending in ${currency}`);
        }
        for (const [range, length] of [
          ["6m", 6],
          ["12m", 12],
          ["24m", 24],
        ] as const) {
          const window = incomeSpendingWindow(data, range);
          expect(window.months.length).toBe(length);
          expect(window.months[length - 1]).toBe("2026-10");
          const query = { currency, startDate: `${window.months[0]}-01`, endDateExclusive: "2026-11-01" };
          const incomeTotal = BigInt(await runReport(client, "incomeTotal", query));
          const spendingTotal = BigInt(await runReport(client, "spendingTotal", query));
          expect(BigInt(window.incomeTotalMinor)).toBe(incomeTotal);
          expect(BigInt(window.spendingTotalMinor)).toBe(spendingTotal);
          expect(BigInt(window.netTotalMinor)).toBe(incomeTotal - spendingTotal);
          const figs = incomeSpendingFigures(window, "2026-12-11");
          expect(figs.incomeMinor).toBe(incomeTotal);
          expect(figs.spendingMinor).toBe(spendingTotal);
          expect(figs.leftOverMinor).toBe(incomeTotal - spendingTotal);
          expect(figs.soFar).toBe(null);
          expect(figs.wholeMonths).toBe(length);
          const nets = window.net.map((v) => BigInt(v));
          const maxNet = nets.reduce((a, b) => (b > a ? b : a));
          const minNet = nets.reduce((a, b) => (b < a ? b : a));
          expect(figs.best?.netMinor).toBe(maxNet);
          expect(figs.best?.month).toBe(window.months[nets.indexOf(maxNet)]);
          expect(figs.lowest?.netMinor).toBe(minNet);
          expect(figs.lowest?.month).toBe(window.months[nets.indexOf(minNet)]);
        }
      }
    });

    it("R25: figures leave out a month in progress and handle zero income", async () => {
      const data = await loadIncomeAndSpending(await fixtureClient(), "EUR");
      if (data === null) {
        throw new Error("no EUR income/spending");
      }
      const window = incomeSpendingWindow(data, "12m");
      const during = incomeSpendingFigures(window, "2026-10-15");
      expect(during.soFar).toBe("2026-10");
      expect(during.wholeMonths).toBe(11);
      expect(during.best?.month === "2026-10").toBe(false);
      expect(during.lowest?.month === "2026-10").toBe(false);
      expect(during.leftOverShare !== null && during.leftOverShare > 0).toBe(true);
      // Zero income gives a null share.
      const zeroIncome = incomeSpendingFigures(
        { months: ["2026-09"], income: [0], spending: [5000], net: [-5000], incomeSources: {}, incomeTotalMinor: 0, spendingTotalMinor: 5000, netTotalMinor: -5000 },
        "2026-12-11",
      );
      expect(zeroIncome.leftOverShare).toBe(null);
      expect(zeroIncome.leftOverMinor).toBe(-5000n);
      expect(zeroIncome.best).toEqual({ month: "2026-09", netMinor: -5000n });
    });

    it("R26: income sources sum to monthly income, and table rows tag best and lowest whole months", async () => {
      for (const currency of ["EUR", "RON"]) {
        const data = await loadIncomeAndSpending(await fixtureClient(), currency);
        if (data === null) {
          throw new Error(`no income/spending in ${currency}`);
        }
        // Every month's income sources sum to that month's income.
        for (const [index, month] of data.months.entries()) {
          const sources = data.incomeSources[month] ?? [];
          expect(sum(sources.map((s) => s.amountMinor))).toBe(BigInt(data.income[index] ?? 0));
        }
        const window = incomeSpendingWindow(data, "12m");
        const figs = incomeSpendingFigures(window, "2026-12-11");
        const rows = incomeSpendingRows(window, figs);
        expect(rows.length).toBe(12);
        expect(rows[0]?.month).toBe("2026-10");
        expect(rows[11]?.month).toBe("2025-11");
        expect(rows.filter((r) => r.tag === "best").map((r) => r.month)).toEqual([figs.best?.month]);
        expect(rows.filter((r) => r.tag === "lowest").map((r) => r.month)).toEqual([figs.lowest?.month]);
        expect(rows.reduce((a, r) => a + r.incomeMinor, 0n)).toBe(figs.incomeMinor);
        expect(rows.reduce((a, r) => a + r.spendingMinor, 0n)).toBe(figs.spendingMinor);
        expect(rows.reduce((a, r) => a + r.leftOverMinor, 0n)).toBe(figs.leftOverMinor);
      }
      // Single whole month is tagged "best" only, never both.
      const one = {
        months: ["2026-09"],
        income: [10000],
        spending: [4000],
        net: [6000],
        incomeSources: {},
        incomeTotalMinor: 10000,
        spendingTotalMinor: 4000,
        netTotalMinor: 6000,
      };
      const oneRows = incomeSpendingRows(one, incomeSpendingFigures(one, "2026-12-11"));
      expect(oneRows[0]?.tag).toBe("best");
    });
  });
}

{
  // The data behind the income to categories Sankey. Expected values come from snapshot.json by a
  // throwaway script that does not use the report SQL (monthly figures in minor units):
  //   EUR 2026-09: income 280,000 (Salary), spending 112,655.   EUR 2025-12: income 270,000, spending
  //   106,466 (expenses 115,465 less the Household refund 8,999).
  //   RON 2026-09: no income, spending 37,044.   RON 2026-08: income 67,598, spending 20,905.
  //   RON whole range: income 572,803, spending 621,055, so 48,252 comes from savings.

  const whole = { startDate: "2024-09-01", endDateExclusive: "2026-11-01" };

  function month(value: string) {
    return { startDate: `${value}-01`, endDateExclusive: nextMonthStart(value) };
  }

  function sum(values: readonly (number | bigint)[]): bigint {
    return values.reduce<bigint>((total, value) => total + BigInt(value), 0n);
  }

  describe("money flow data on mirror-1.1.json", () => {
    // Each sweep gets its own test so a failure names the currency and each has its own time budget.
    async function checkPeriod(client: Awaited<ReturnType<typeof fixtureClient>>, currency: string, period: typeof whole) {
      const flow = await loadMoneyFlow(client, currency, period);
      const window = { ...period, currency };
      const incomeTotal = BigInt(await runReport(client, "incomeTotal", window));
      const spendingTotal = BigInt(await runReport(client, "spendingTotal", window));
      if (flow === null) {
        expect(incomeTotal).toBe(0n);
        expect(spendingTotal).toBe(0n);
        return;
      }
      expect(BigInt(flow.incomeTotalMinor)).toBe(incomeTotal);
      expect(BigInt(flow.spendingTotalMinor)).toBe(spendingTotal);
      expect(sum(flow.income.map((row) => row.netMinor))).toBe(incomeTotal);
      expect(sum(flow.spending.map((row) => row.netMinor))).toBe(spendingTotal);
      // The middle node ("Money in"): sources are the income categories with a positive net,
      // the categories with a negative spending net (refunds) and the savings shortfall; sinks
      // are the spending categories with a positive net, the income categories with a negative
      // net (reversals) and "not spent". Every category is drawn, so both sides are equal.
      const positiveNets = (rows: readonly { netMinor: number | bigint }[]) =>
        sum(rows.filter((row) => BigInt(row.netMinor) > 0n).map((row) => row.netMinor));
      const negativeNets = (rows: readonly { netMinor: number | bigint }[]) =>
        -sum(rows.filter((row) => BigInt(row.netMinor) < 0n).map((row) => row.netMinor));
      expect(BigInt(flow.refundsMinor)).toBe(negativeNets(flow.spending));
      expect(BigInt(flow.reversalsMinor)).toBe(negativeNets(flow.income));
      const into = positiveNets(flow.income) + negativeNets(flow.spending) + BigInt(flow.shortfallMinor);
      const out = positiveNets(flow.spending) + negativeNets(flow.income) + BigInt(flow.notSpentMinor);
      expect(into).toBe(out);
      // The drawn "Not spent" (or "From savings") is the summary's figure.
      expect(BigInt(flow.notSpentMinor) - BigInt(flow.shortfallMinor)).toBe(incomeTotal - spendingTotal);
      // At most one of the two balancing nodes exists.
      expect(BigInt(flow.notSpentMinor) === 0n || BigInt(flow.shortfallMinor) === 0n).toBe(true);
    }

    for (const currency of ["EUR", "RON"]) {
      // One test per calendar year keeps each sweep well under a second.
      for (const year of ["2024", "2025", "2026"]) {
        it(`${currency}: in-flow equals out-flow, and the totals equal incomeTotal and spendingTotal, in every month of ${year}`, async () => {
          const client = await fixtureClient();
          const months = await runReport(client, "transactionMonths", { currency });
          const inYear = months.filter((value) => value.startsWith(year));
          for (const period of inYear.map(month)) {
            await checkPeriod(client, currency, period);
          }
        });
      }

      it(`${currency}: in-flow equals out-flow, and the totals equal incomeTotal and spendingTotal, over the whole range`, async () => {
        await checkPeriod(await fixtureClient(), currency, whole);
      });

      it(`${currency}: Categories and Money flow colour categories in the Spending view's series order`, async () => {
        const client = await fixtureClient();
        const spending = await loadMonthlySpending(client, currency);
        const order = (spending?.series ?? []).map((series) => series.categoryId);
        expect(order.length).toBeGreaterThan(0);
        expect((await loadCategoryBreakdown(client, currency, whole))?.colourOrder).toEqual(order);
        expect((await loadMoneyFlow(client, currency, whole))?.colourOrder).toEqual(order);
        expect((await loadMoneyFlow(client, currency, month("2026-09")))?.colourOrder).toEqual(order);
      });
    }

    it("EUR September 2026: Salary 280,000 flows to 112,655 of spending and 167,345 not spent", async () => {
      const flow = await loadMoneyFlow(await fixtureClient(), "EUR", month("2026-09"));
      expect(flow?.income.map((row) => [row.name, row.netMinor])).toEqual([["Salary", 280000]]);
      expect(flow?.spendingTotalMinor).toBe(112655);
      expect(flow?.notSpentMinor).toBe(167345);
      expect(flow?.shortfallMinor).toBe(0);
    });

    it("EUR December 2025: the refund-only category is a source, so Not spent is income minus net spending", async () => {
      const flow = await loadMoneyFlow(await fixtureClient(), "EUR", month("2025-12"));
      expect(flow?.spendingTotalMinor).toBe(106466);
      expect(flow?.refundsMinor).toBe(8999);
      // In: Salary 270,000 + Refunds: Household 8,999. Out: spending 115,465 + not spent 163,534.
      expect(flow?.notSpentMinor).toBe(270000 - 106466);
      expect(flow?.spending.find((row) => row.name === "Household")?.netMinor).toBe(-8999);
    });

    it("RON September 2026 has spending and no income: the whole spending comes from savings", async () => {
      const flow = await loadMoneyFlow(await fixtureClient(), "RON", month("2026-09"));
      expect(flow?.income.length).toBe(0);
      expect(flow?.shortfallMinor).toBe(37044);
      expect(flow?.notSpentMinor).toBe(0);
    });

    it("RON whole range: income 572,803 falls short of spending 621,055 by 48,252; August 2026 is a surplus", async () => {
      const client = await fixtureClient();
      const flow = await loadMoneyFlow(client, "RON", whole);
      expect(flow?.incomeTotalMinor).toBe(572803);
      expect(flow?.spendingTotalMinor).toBe(621055);
      expect(flow?.shortfallMinor).toBe(48252);
      const august = await loadMoneyFlow(client, "RON", month("2026-08"));
      expect(august?.notSpentMinor).toBe(67598 - 20905);
    });

    it("no data gives null", async () => {
      expect(await loadMoneyFlow(await fixtureClient(), "USD", whole)).toBe(null);
      expect(await loadMoneyFlow(await fixtureClient(), "EUR", month("2023-01"))).toBe(null);
    });

    it("R29: perHundred rounds by largest remainder so the parts always make 100", async () => {
      expect(perHundred([])).toEqual([]);
      expect(perHundred([{ id: "z", label: "Zero", amountMinor: 0n, colour: "#000" }])).toEqual([]);
      // Three equal thirds: 34 + 33 + 33 = 100.
      const thirds = perHundred([
        { id: "a", label: "A", amountMinor: 100n, colour: "#111" },
        { id: "b", label: "B", amountMinor: 100n, colour: "#222" },
        { id: "c", label: "C", amountMinor: 100n, colour: "#333" },
      ]);
      expect(thirds.map((p) => p.units)).toEqual([34, 33, 33]);
      // Real fixture months: outflows + not spent always sum to 100.
      const client = await fixtureClient();
      for (const [currency, period] of [
        ["EUR", month("2026-09")],
        ["EUR", month("2025-12")],
        ["RON", month("2026-09")],
        ["RON", month("2026-08")],
      ] as const) {
        const flow = await loadMoneyFlow(client, currency, period);
        expect(flow !== null).toBe(true);
        if (flow === null) {
          continue;
        }
        const parts = perHundred([
          ...flow.spending
            .filter((row) => BigInt(row.netMinor) > 0n)
            .map((row) => ({ id: row.categoryID, label: row.name, amountMinor: BigInt(row.netMinor), colour: "#000" })),
          ...(BigInt(flow.notSpentMinor) > 0n ? [{ id: "not-spent", label: "Not spent", amountMinor: BigInt(flow.notSpentMinor), colour: "#000" }] : []),
        ]);
        expect(parts.reduce((a, p) => a + p.units, 0)).toBe(100);
      }
    });

    it("R29: transfers out of spending accounts and flow payees", async () => {
      const client = await fixtureClient();
      // March 2025 has a €500.00 transfer from Current account (a spending account) to Savings.
      const march = await loadMoneyFlow(client, "EUR", month("2025-03"));
      expect(march?.transfersOutMinor).toBe(50000);
      // September 2026 has no transfer out of spending accounts.
      const sept = await loadMoneyFlow(client, "EUR", month("2026-09"));
      expect(sept?.transfersOutMinor).toBe(0);
      // Income category payees sum to Salary in Sep 2026.
      const salaryID = sept?.income.find((row) => row.name === "Salary")?.categoryID;
      expect(salaryID !== undefined).toBe(true);
      if (salaryID !== undefined) {
        const payees = await loadFlowPayees(client, { kind: "income", categoryID: salaryID, currency: "EUR", ...month("2026-09") });
        expect(payees.reduce((a, p) => a + p.amountMinor, 0n)).toBe(280000n);
      }
    });
  });
}

{
  // The data behind the monthly spending chart. Expected totals come from prototype/backupfixture/
  // testdata/snapshot.json by a throwaway script that does not use the report SQL: for each
  // transaction on an account of the currency, expense adds `amountMinor`, refund subtracts it, and
  // the other types add nothing (a split expense is counted by its legs, which sum to its amount).
  //   EUR: 2,895,921 minor units (175 expenses and 1 refund over 26 months)
  //   RON:   621,055 minor units
  // The same totals come from summing the ledger entries on expense_category accounts
  // (debit minus credit), per currency.

  function sum(values: readonly (number | bigint)[]): bigint {
    return values.reduce<bigint>((total, value) => total + BigInt(value), 0n);
  }

  describe("monthly spending data on mirror-1.1.json", () => {
    it("month helpers", () => {
      expect(monthRange("2025-11", "2026-02")).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
      expect(monthRange("2026-02", "2026-02")).toEqual(["2026-02"]);
      expect(nextMonthStart("2025-12")).toBe("2026-01-01");
      expect(nextMonthStart("2026-10")).toBe("2026-11-01");
    });

    it("EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative", async () => {
      const data = await loadMonthlySpending(await fixtureClient(), "EUR");
      expect(data === null).toBe(false);
      if (data === null) {
        return;
      }
      expect(data.months.length).toBe(26);
      expect(data.months[0]).toBe("2024-09");
      expect(data.months[25]).toBe("2026-10");
      expect(data.totalMinor).toBe(2895921);
      const plotted = data.series.flatMap((series) => series.values);
      expect(sum(plotted)).toBe(2895921n);
      for (const series of data.series) {
        expect(series.values.length).toBe(26);
      }
      const household = data.series.find((series) => series.name === "Household");
      expect(household?.values[data.months.indexOf("2025-12")]).toBe(-8999);
      expect(household?.values[data.months.indexOf("2025-11")]).toBe(8999);
      // Income categories are not in the chart.
      expect(data.series.some((series) => series.name === "Salary")).toBe(false);
    });

    it("RON: the plotted series sum to spendingTotal, quiet months are 0", async () => {
      const data = await loadMonthlySpending(await fixtureClient(), "RON");
      expect(data === null).toBe(false);
      if (data === null) {
        return;
      }
      expect(data.totalMinor).toBe(621055);
      expect(sum(data.series.flatMap((series) => series.values))).toBe(621055n);
      expect(data.months[0]).toBe("2024-09");
    });

    it("no data for a currency gives null", async () => {
      expect(await loadMonthlySpending(await fixtureClient(), "USD")).toBe(null);
    });

    it("R23: a range is the last 6, 12 or 24 months, and its bars add up to spendingTotal (property)", async () => {
      expect(spendingRangeOf(undefined)).toBe("12m");
      expect(spendingRangeOf("6m")).toBe("6m");
      expect(spendingRangeOf("all")).toBe("12m");
      for (const currency of ["EUR", "RON"]) {
        const data = await loadMonthlySpending(await fixtureClient(), currency);
        if (data === null) {
          throw new Error(`no spending in ${currency}`);
        }
        for (const [range, length] of [["6m", 6], ["12m", 12], ["24m", 24]] as const) {
          const window = rangeWindow(data, range);
          expect(window.months.length).toBe(length);
          expect(window.months[length - 1]).toBe("2026-10");
          const first = window.months[0] ?? "";
          const total = await runReport(await fixtureClient(), "spendingTotal", { currency, startDate: `${first}-01`, endDateExclusive: "2026-11-01" });
          expect(sum(window.series.flatMap((series) => series.values))).toBe(BigInt(total));
          expect(monthTotals(window).reduce((a, b) => a + b, 0n)).toBe(BigInt(total));
          // Only categories with activity in the range stay.
          for (const series of window.series) {
            expect(series.values.some((value) => BigInt(value) !== 0n)).toBe(true);
          }
        }
      }
    });

    it("R23: the four figures count whole months only", async () => {
      const data = await loadMonthlySpending(await fixtureClient(), "EUR");
      if (data === null) {
        throw new Error("no EUR spending");
      }
      const window = rangeWindow(data, "12m");
      const totals = monthTotals(window);
      // Today after the data: every month is whole.
      const after = spendingFigures(window, "2026-12-11");
      expect(after.soFar).toBe(null);
      expect(after.wholeMonths).toBe(12);
      expect(after.totalMinor).toBe(totals.reduce((a, b) => a + b, 0n));
      const max = totals.reduce((a, b) => (b > a ? b : a));
      const min = totals.reduce((a, b) => (b < a ? b : a));
      expect(after.biggest?.amountMinor).toBe(max);
      expect(after.smallest?.amountMinor).toBe(min);
      expect(after.biggest?.month).toBe(window.months[totals.indexOf(max)]);
      // Today in October 2026: October is "so far", outside the average, the biggest and the smallest.
      const during = spendingFigures(window, "2026-10-15");
      expect(during.soFar).toBe("2026-10");
      expect(during.wholeMonths).toBe(11);
      expect(during.totalMinor).toBe(after.totalMinor);
      const whole = totals.slice(0, 11).reduce((a, b) => a + b, 0n);
      expect(during.averageMinor).toBe(BigInt(Math.round(Number(whole) / 11)));
      expect(during.biggest?.month === "2026-10").toBe(false);
    });

    it("R23: a month beside the chart adds up to its bar, each category against its other whole months", async () => {
      const data = await loadMonthlySpending(await fixtureClient(), "EUR");
      if (data === null) {
        throw new Error("no EUR spending");
      }
      const window = rangeWindow(data, "12m");
      const totals = monthTotals(window);
      for (const [index, month] of window.months.entries()) {
        const rows = monthBreakdown(window, month, "2026-12-11");
        expect(rows.reduce((a, row) => a + row.amountMinor, 0n)).toBe(totals[index]);
        for (let i = 1; i < rows.length; i++) {
          expect((rows[i - 1]?.amountMinor ?? 0n) >= (rows[i]?.amountMinor ?? 0n)).toBe(true);
        }
      }
      // December 2025: Household's refund month is negative and listed; its average is over the other 11 months.
      const december = monthBreakdown(window, "2025-12", "2026-12-11");
      const household = december.find((row) => row.name === "Household");
      expect(household?.amountMinor).toBe(-8999n);
      const series = window.series.find((entry) => entry.name === "Household");
      const others = (series?.values ?? []).filter((_, i) => window.months[i] !== "2025-12").reduce<bigint>((a, v) => a + BigInt(v), 0n);
      expect(household?.averageMinor).toBe(BigInt(Math.round(Number(others) / 11)));
      expect(monthBreakdown(window, "2020-01", "2026-12-11")).toEqual([]);
    });

    it("R24: heat table covers the last 6 months and its totals equal the bars' totals", async () => {
      for (const currency of ["EUR", "RON"]) {
        const data = await loadMonthlySpending(await fixtureClient(), currency);
        if (data === null) {
          throw new Error(`no spending in ${currency}`);
        }
        for (const range of ["6m", "12m", "24m"] as const) {
          const window = rangeWindow(data, range);
          const heat = heatTableData(window);
          expect(heat.months).toEqual(window.months.slice(-6));
          expect(heat.months.length).toBe(6);
          const barTotals = monthTotals(window).slice(-6);
          expect(heat.totals).toEqual(barTotals);
          expect(heat.grandTotalMinor).toBe(barTotals.reduce((a, b) => a + b, 0n));
          // Rows are sorted largest 6-month total first and each row's total is the sum of its cells.
          for (let i = 0; i < heat.rows.length; i++) {
            const row = heat.rows[i]!;
            expect(row.values.length).toBe(6);
            expect(row.values.reduce((a, b) => a + b, 0n)).toBe(row.totalMinor);
            if (i > 0) {
              expect(heat.rows[i - 1]!.totalMinor >= row.totalMinor).toBe(true);
            }
          }
        }
      }
      expect(heatMix(0n, 100n)).toBe(null);
      expect(heatMix(-50n, 100n)).toBe(null);
      expect(heatMix(100n, 100n)).toBe(30);
      expect((heatMix(20n, 100n) ?? 0) < (heatMix(80n, 100n) ?? 0)).toBe(true);
      expect(trendPoints([])).toBe("");
      expect(trendPoints([50n])).toBe("2.00,11.00 62.00,11.00");
      expect(trendPoints([0n, 50n, 100n])).toBe("2.00,20.00 32.00,11.00 62.00,2.00");
    });
  });

  describe("R27: category comparisons and lookup", () => {
    it("loads category names by id and returns null for unknown ids", async () => {
      const client = await fixtureClient();
      expect(await loadCategoryName(client, "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9")).toBe("Groceries");
      expect(await loadCategoryName(client, "not-a-category")).toBe(null);
    });

    it("compares Sep 2026 against last year, previous month and 12-month average", async () => {
      const client = await fixtureClient();
      const period = { key: "month:2026-09", startDate: "2026-09-01", endDateExclusive: "2026-10-01", fromMonth: "2026-09", toMonth: "2026-09" };
      const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
      const [ly, prev, avg] = await Promise.all([
        loadCategoryComparison(client, "EUR", period, "lastYear", "2026-12-11"),
        loadCategoryComparison(client, "EUR", period, "previous", "2026-12-11"),
        loadCategoryComparison(client, "EUR", period, "average", "2026-12-11"),
      ]);
      expect(monthSpan("2026-01", "2026-10")).toBe(10);
      expect(ly.fromMonth).toBe("2025-09");
      expect(ly.amounts.get(groceries)).toBe(15886n);
      expect(prev.fromMonth).toBe("2026-08");
      expect(prev.amounts.get(groceries)).toBe(20725n);
      expect(avg.averageMonths).toBe(12);
      // Average over 12 months before 2026-09 differs from both Sep 2025 and Aug 2026.
      const avgVal = avg.amounts.get(groceries) ?? 0n;
      expect(avgVal > 0n && avgVal !== 15886n && avgVal !== 20725n).toBe(true);
    });
  });

  describe("R28: category detail and payees", () => {
    it("payees add up to the category total for every category, currency and period (property)", async () => {
      const client = await fixtureClient();
      const periods = [
        { key: "month:2026-09", startDate: "2026-09-01", endDateExclusive: "2026-10-01", fromMonth: "2026-09", toMonth: "2026-09" },
        { key: "month:2025-12", startDate: "2025-12-01", endDateExclusive: "2026-01-01", fromMonth: "2025-12", toMonth: "2025-12" },
        { key: "last12", startDate: "2025-11-01", endDateExclusive: "2026-11-01", fromMonth: "2025-11", toMonth: "2026-10" },
      ];
      for (const currency of ["EUR", "RON"]) {
        for (const period of periods) {
          const breakdown = await loadCategoryBreakdown(client, currency, period);
          if (breakdown === null) {
            continue;
          }
          for (const row of breakdown.rows) {
            const payees = await loadCategoryPayees(client, {
              categoryID: row.categoryID,
              currency,
              startDate: period.startDate,
              endDateExclusive: period.endDateExclusive,
            });
            const payeeSum = payees.reduce((a, p) => a + p.amountMinor, 0n);
            expect(payeeSum).toBe(BigInt(row.netSpendingMinor));
          }
        }
      }
    });

    it("loads four figures, twelve monthly bars and payees matching period total", async () => {
      const client = await fixtureClient();
      const period = { key: "month:2026-09", startDate: "2026-09-01", endDateExclusive: "2026-10-01", fromMonth: "2026-09", toMonth: "2026-09" };
      const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
      const breakdown = await loadCategoryBreakdown(client, "EUR", period);
      expect(breakdown !== null).toBe(true);
      const detail = await loadCategoryDetail(client, "EUR", period, groceries, breakdown?.totalMinor ?? 0, "2026-12-11");
      expect(detail.periodMinor).toBe(14536n);
      expect(detail.transactionCount).toBe(3);
      expect(detail.months.length).toBe(12);
      expect(detail.months[0]?.month).toBe("2025-10");
      expect(detail.months[11]?.month).toBe("2026-09");
      expect(detail.months[11]?.amountMinor).toBe(14536n);
      expect(detail.months.reduce((a, m) => a + m.amountMinor, 0n)).toBe(detail.twelveMonthsMinor);
      expect(detail.averageMonths).toBe(12);
      expect(detail.payees.reduce((a, p) => a + p.amountMinor, 0n)).toBe(detail.periodMinor);
      expect(detail.payees.length).toBeGreaterThan(0);
    });
  });
}

{
  /** Paths of every non-integer `number` in a report result, walking arrays and objects. */
  function fractionalPaths(value: unknown, path = "result"): string[] {
    if (typeof value === "number") {
      return Number.isInteger(value) ? [] : [`${path} = ${String(value)}`];
    }
    if (Array.isArray(value)) {
      return value.flatMap((item, i) => fractionalPaths(item, `${path}[${i}]`));
    }
    if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
      return Object.entries(value).flatMap(([key, item]) => fractionalPaths(item, `${path}.${key}`));
    }

    return [];
  }

  describe("fractionalPaths", () => {
    it("finds fractions at any depth and ignores integers and bigints", () => {
      expect(fractionalPaths({ a: [1, { b: 2.5 }], c: 3n, d: "1.5", e: null })).toEqual(["result.a[1].b = 2.5"]);
      expect(fractionalPaths([Number.NaN])).toEqual(["result[0] = NaN"]);
      expect(fractionalPaths([1, 2, 3])).toEqual([]);
    });
  });

  describe("every registered report on mirror-1.1.json", () => {
    const names = Object.keys(registry) as ReportName[];

    it("has at least one report", () => {
      expect(names.length).toBeGreaterThan(0);
    });

    for (const name of names) {
      it(`${name} has sample params and returns no fractional number`, async () => {
        const spec: { sampleParams: unknown } = registry[name];
        expect("sampleParams" in spec).toBeTruthy();
        const client = await fixtureClient();
        const run = runReport as (c: typeof client, n: ReportName, p: unknown) => Promise<unknown>;
        const result = await run(client, name, spec.sampleParams);
        expect(fractionalPaths(result)).toEqual([]);
      });
    }
  });

  describe("ledgerIntegrity", () => {
    it("has equal debit and credit per currency", async () => {
      const result = await runReport(await fixtureClient(), "ledgerIntegrity", {});
      expect(result.length).toBeGreaterThan(0);
      expect(result.map((row) => row.currency)).toContain("EUR");
      for (const row of result) {
        expect(row.debit).toEqual(row.credit);
      }
    });
  });
}

const groceryWindows: readonly (readonly [string, string])[] = [
  ["2025-11-01", "2025-12-01"],
  ["2025-12-01", "2026-01-01"],
  ["2026-01-01", "2026-02-01"],
  ["2026-09-01", "2026-10-01"],
  ["2025-10-01", "2026-11-01"],
  ["2024-09-01", "2026-11-01"],
];

describe("categoryTransactions on mirror-1.1.json", () => {
  it("each category's rows sum to its categoryActivity net, in every window and currency", async () => {
    const client = await fixtureClient();
    for (const currency of ["EUR", "RON"]) {
      for (const [startDate, endDateExclusive] of groceryWindows) {
        const activity = await runReport(client, "categoryActivity", { startDate, endDateExclusive, currency });
        for (const category of activity) {
          const rows = await runReport(client, "categoryTransactions", {
            categoryID: category.categoryID,
            currency,
            startDate,
            endDateExclusive,
          });
          const total = rows.reduce((sum, row) => sum + BigInt(row.amountMinor), 0n);
          expect(total).toBe(BigInt(category.netSpendingMinor));
          expect(rows.length).toBe(Number(category.transactionCount));
          const ordered = [...rows].sort((a, b) => (a.date + a.transactionID).localeCompare(b.date + b.transactionID));
          expect(rows.map((row) => row.transactionID)).toEqual(ordered.map((row) => row.transactionID));
        }
      }
    }
  });
});

describe("loadProducts on mirror-1.1.json", () => {
  const september = { startDate: "2026-09-01", endDateExclusive: "2026-10-01" };

  it("counts every product and sums every line, whatever the report's limit", async () => {
    const loaded = await loadProducts(await fixtureClient(), "EUR", september);
    expect(loaded?.products.length).toBe(3);
    expect(loaded?.totalMinor).toBe(1110n);
  });

  it("maps a window with no rows to null", async () => {
    expect(await loadProducts(await fixtureClient(), "RON", september)).toBe(null);
  });
});

describe("trendLedgerActivity on mirror-1.1.json", () => {
  it("is ordered by month first", async () => {
    const rows = await runReport(await fixtureClient(), "trendLedgerActivity", {
      startDate: "2025-11-01",
      endDateExclusive: "2026-02-01",
      currency: "EUR",
    });
    expect(rows.length).toBe(23);
    expect(rows.map((r) => r.month)).toEqual([...rows.map((r) => r.month)].sort());
  });
});

describe("netWorthHistory on mirror-1.1.json", () => {
  it("ends on the sum of the EUR account balances", async () => {
    const client = await fixtureClient();
    const points = await runReport(client, "netWorthHistory", {
      currency: "EUR",
      startDate: "2024-09-01",
      endDate: "2026-12-31",
      includeArchived: true,
    });
    const balances = await runReport(client, "accountBalances", { includeArchived: true });
    const eurSum = balances.filter((b) => b.currency === "EUR").reduce((sum, b) => sum + Number(b.balanceMinor), 0);
    expect(points.length).toBe(159);
    expect(points[points.length - 1]?.balanceMinor).toBe(eurSum);
  });
});

describe("payee SQL ports on mirror-1.1.json", () => {
  for (const currency of ["EUR", "RON"]) {
    for (const year of ["2024", "2025", "2026"]) {
      it(`${currency} ${year}: payeeActivity summed plus withoutPayeeNetSpending equals spendingTotal`, async () => {
        const client = await fixtureClient();
        const months = (await runReport(client, "transactionMonths", { currency })).filter((ym) => ym.startsWith(year));
        expect(months.length).toBeGreaterThan(0);
        for (const ym of months) {
          const window = { currency, startDate: `${ym}-01`, endDateExclusive: nextMonthStart(ym) };
          const [activity, withoutPayee, total] = await Promise.all([
            runReport(client, "payeeActivity", window),
            runReport(client, "withoutPayeeNetSpending", window),
            runReport(client, "spendingTotal", window),
          ]);
          const payeeSum = activity.reduce((sum, row) => sum + BigInt(row.netSpendingMinor), 0n);
          expect(payeeSum + BigInt(withoutPayee)).toBe(BigInt(total));
        }
      });
    }
  }

  it("reporting date override moves the 2026-09-12 split from September to August in payeeActivity, payeeMonthlyActivity and payeeTransactions", async () => {
    const supermarketAlfa = "1B676976-85C5-4E10-AD95-8673FF4B024F";
    const splitTxnId = "612EFDFE-1AA3-4C40-BDA5-5752B7B2364D";
    const client = await fixtureClient14WithReportingDates([
      { transaction_id: splitTxnId, reporting_date: "2026-08-31" },
    ]);

    const augActivity = await runReport(client, "payeeActivity", {
      currency: "EUR",
      startDate: "2026-08-01",
      endDateExclusive: "2026-09-01",
    });
    const sepActivity = await runReport(client, "payeeActivity", {
      currency: "EUR",
      startDate: "2026-09-01",
      endDateExclusive: "2026-10-01",
    });
    const augAlfa = augActivity.find((r) => r.payeeID === supermarketAlfa);
    const sepAlfa = sepActivity.find((r) => r.payeeID === supermarketAlfa);
    // August had 9411 (1 txn), now 9411 + 1110 = 10521 (2 txns); September had 10827 (2 txns), now 9717 (1 txn).
    expect(augAlfa?.netSpendingMinor).toBe(10521);
    expect(augAlfa?.transactionCount).toBe(2);
    expect(sepAlfa?.netSpendingMinor).toBe(9717);
    expect(sepAlfa?.transactionCount).toBe(1);

    const monthly = await runReport(client, "payeeMonthlyActivity", {
      payeeID: supermarketAlfa,
      currency: "EUR",
      startDate: "2026-08-01",
      endDateExclusive: "2026-10-01",
    });
    expect(monthly).toEqual([
      { month: "2026-08", netSpendingMinor: 10521, transactionCount: 2 },
      { month: "2026-09", netSpendingMinor: 9717, transactionCount: 1 },
    ]);

    const augTxns = await runReport(client, "payeeTransactions", {
      payeeID: supermarketAlfa,
      currency: "EUR",
      startDate: "2026-08-01",
      endDateExclusive: "2026-09-01",
    });
    const sepTxns = await runReport(client, "payeeTransactions", {
      payeeID: supermarketAlfa,
      currency: "EUR",
      startDate: "2026-09-01",
      endDateExclusive: "2026-10-01",
    });
    expect(augTxns.map((r) => r.transactionID)).toContain(splitTxnId);
    const moved = augTxns.find((r) => r.transactionID === splitTxnId);
    expect(moved).toEqual({
      transactionID: splitTxnId,
      date: "2026-09-12",
      reportingDate: "2026-08-31",
      type: "expense",
      amountMinor: 1110,
      categoryName: null,
      isSplit: true,
      note: null,
    });
    expect(sepTxns.map((r) => r.transactionID)).not.toContain(splitTxnId);
    expect(sepTxns.length).toBe(1);
  });
});
