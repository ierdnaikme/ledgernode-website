import { fixtureClient } from "../reports/fixture";
import { runReport } from "../reports/run";
import { describe, expect, it } from "../test/runner";
import { defaultSort, type Filter } from "./filters";
import { loadRunningBalances, ownAmounts, runningBalanceAccount, runningBalances } from "./runningBalance";
import { loadTransactions } from "./transactionsQuery";

const currentAccount = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2";
const chip = (id: string): Filter => ({ key: 1, field: "account", op: "oneOf", values: [id], labels: ["x"], fromRoute: true });
const only = { filters: [chip(currentAccount)], types: [], period: null, search: "", sort: defaultSort };

async function listOf(accountId: string): Promise<readonly string[]> {
  const page = await loadTransactions(await fixtureClient(), { filters: [chip(accountId)], search: "", sort: defaultSort, limit: 100_000 });

  return page.rows.map((row) => row.id);
}

describe("the running balance (RD6)", () => {
  it("subtracts each newer row's own amount from the balance", () => {
    expect(runningBalances(1_000n, [200n, -50n, 300n])).toEqual([1_000n, 800n, 850n]);
    expect(runningBalances(5n, [])).toEqual([]);
  });

  it("equals the account's balance on the newest row, and zero before the oldest, for every account", async () => {
    const client = await fixtureClient();
    const accounts = await runReport(client, "accountBalances", { includeArchived: true });
    for (const account of accounts) {
      const ids = await listOf(account.id);
      const [running, amounts] = await Promise.all([loadRunningBalances(client, account.id, ids), ownAmounts(client, account.id)]);
      expect(running.get(ids[0]!)).toBe(BigInt(account.balanceMinor));
      const oldest = ids[ids.length - 1]!;
      // Before the first transaction there was nothing: the oldest row's balance is its own amount.
      expect(running.get(oldest)! - amounts.get(oldest)!).toBe(0n);
    }
  });

  it("adds an incoming transfer", async () => {
    const client = await fixtureClient();
    const accounts = await runReport(client, "accountBalances", { includeArchived: true });
    const savings = accounts.find((account) => account.type === "savings")!;
    const page = await loadTransactions(client, { filters: [chip(savings.id)], search: "", sort: defaultSort, limit: 100_000 });
    const incoming = page.rows.find((row) => row.type === "transfer" && row.accountName !== savings.name);
    expect(incoming !== undefined).toBe(true);
    // The row's own amount is the sender's (money out); on Savings it is money in.
    expect(BigInt(incoming!.signedMinor) < 0n).toBe(true);
    const amounts = await ownAmounts(client, savings.id);
    expect(amounts.get(incoming!.id)! > 0n).toBe(true);
    const ids = page.rows.map((row) => row.id);
    const running = await loadRunningBalances(client, savings.id, ids);
    const at = ids.indexOf(incoming!.id);
    const before = at + 1 < ids.length ? running.get(ids[at + 1]!)! : 0n;
    expect(running.get(incoming!.id)!).toBe(before + amounts.get(incoming!.id)!);
  });

  it("shows only for the route's one account chip, newest first, and nothing else", () => {
    expect(runningBalanceAccount(only)).toBe(currentAccount);
    expect(runningBalanceAccount({ ...only, search: "luna" })).toBe(null);
    expect(runningBalanceAccount({ ...only, types: ["expense"] })).toBe(null);
    expect(runningBalanceAccount({ ...only, period: "thisMonth" })).toBe(null);
    expect(runningBalanceAccount({ ...only, sort: { key: "amount", direction: "descending" } })).toBe(null);
    expect(runningBalanceAccount({ ...only, sort: { key: "date", direction: "ascending" } })).toBe(null);
    expect(runningBalanceAccount({ ...only, filters: [chip(currentAccount), { key: 2, field: "category", op: "oneOf", values: ["C"] }] })).toBe(null);
    // An account chip built by hand is not the route's.
    expect(runningBalanceAccount({ ...only, filters: [{ ...chip(currentAccount), fromRoute: undefined }] as unknown as Filter[] })).toBe(null);
    expect(runningBalanceAccount({ ...only, filters: [] })).toBe(null);
  });
});
