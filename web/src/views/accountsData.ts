// Data for the redesigned Accounts page. Balances, types and this month's money
// in and out come from the ported reports (accountBalances, accountMonthlyStats). The per-account
// history and the last transaction date are the website's own (RD7): one query per currency, summed
// as `accountBalances` and `netWorthHistory` sum (debits add, credits subtract, by transaction date).
// Neither joins registry.ts or spec/. Dates are strings; sums are BigInt within signed 64-bit.
import type { Hue } from "../app/chrome";
import type { IconName } from "../app/icons";
import { queryOf } from "../entry/choices";
import type { AccountBalance, AccountType } from "../reports/balanceReports";
import { checkedSum } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { assertCurrencyCode, assertDateRange } from "../reports/validate";
import { addMonths } from "./dashboardData";

/** The colour of an account type: its icon tile, sparkline and, on Transactions, its header. */
export const accountHue: Readonly<Record<AccountType, Hue>> = {
  checking: "blue",
  savings: "teal",
  cash: "green",
  credit_card: "rose",
  loan: "amber",
  property: "violet",
  other: "slate",
};

/** The line icon representing each account type on Dashboard, Accounts and Transactions. */
export const accountIcon: Readonly<Record<AccountType, IconName>> = {
  checking: "bank",
  savings: "arrow-up",
  cash: "cash",
  credit_card: "card",
  loan: "loan",
  property: "home",
  other: "wallet",
};

/** The groups, in the page's order (plan, "Design details: Accounts"); one account type each. */
export const accountGroupOrder = ["checking", "savings", "cash", "credit_card", "loan", "property", "other"] as const satisfies readonly AccountType[];

export interface AccountRow {
  readonly id: string;
  readonly name: string;
  readonly type: AccountType;
  readonly balanceMinor: bigint;
}

export interface AccountGroup<R extends AccountRow = AccountRow> {
  readonly type: AccountType;
  readonly accounts: readonly R[];
  readonly subtotalMinor: bigint;
}

/** The accounts grouped in `accountGroupOrder`, each group in the given order, empty groups left out. */
export function groupAccounts<R extends AccountRow>(accounts: readonly R[]): readonly AccountGroup<R>[] {
  return accountGroupOrder.flatMap((type) => {
    const members = accounts.filter((account) => account.type === type);

    return members.length === 0 ? [] : [{ type, accounts: members, subtotalMinor: checkedSum(members.map((account) => account.balanceMinor)) }];
  });
}

/** Assets (the sum of positive balances) and debts (the sum of negative balances, negative). */
export function assetsAndDebts(accounts: readonly Pick<AccountRow, "balanceMinor">[]): { readonly assetsMinor: bigint; readonly debtsMinor: bigint } {
  return {
    assetsMinor: checkedSum(accounts.filter((a) => a.balanceMinor > 0n).map((a) => a.balanceMinor)),
    debtsMinor: checkedSum(accounts.filter((a) => a.balanceMinor < 0n).map((a) => a.balanceMinor)),
  };
}

/** Positive balances by account type, largest first: "Where your money is". */
export function positiveByType(accounts: readonly AccountRow[]): readonly { readonly type: AccountType; readonly balanceMinor: bigint }[] {
  return accountGroupOrder
    .map((type) => ({ type, balanceMinor: checkedSum(accounts.filter((a) => a.type === type && a.balanceMinor > 0n).map((a) => a.balanceMinor)) }))
    .filter((part) => part.balanceMinor > 0n)
    .sort((a, b) => (a.balanceMinor === b.balanceMinor ? 0 : a.balanceMinor > b.balanceMinor ? -1 : 1));
}

// ---- Per-account history (website-only, RD7) ----

const signed = `CASE ledger_entries.side WHEN 'debit' THEN ledger_entries.amount_minor ELSE -ledger_entries.amount_minor END`;

const accountsOf = `
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
JOIN user_accounts
    ON user_accounts.id = ledger_accounts.user_account_id
JOIN transactions
    ON transactions.id = ledger_entries.transaction_id
WHERE ledger_accounts.kind = 'user_account'
    AND user_accounts.currency = ?
    AND (? = 1 OR user_accounts.is_archived = 0)`;

/** Each account's balance at the end of `startDate`. Arguments: currency, includeArchived, startDate. */
export const accountStartingBalancesSql = `
SELECT user_accounts.id AS account_id, SUM(${signed}) AS balance_minor
${accountsOf}
    AND transactions.transaction_date <= ?
GROUP BY user_accounts.id`;

/** Each account's change per day after `startDate` up to `endDate`. Arguments: currency, includeArchived, startDate, endDate. */
export const accountDailyChangesSql = `
SELECT user_accounts.id AS account_id, transactions.transaction_date AS local_date, SUM(${signed}) AS change_minor
${accountsOf}
    AND transactions.transaction_date > ?
    AND transactions.transaction_date <= ?
GROUP BY user_accounts.id, transactions.transaction_date
HAVING SUM(${signed}) != 0
ORDER BY user_accounts.id, transactions.transaction_date`;

/** Each account's latest transaction date. Arguments: currency, includeArchived. */
export const accountLastDatesSql = `
SELECT user_accounts.id AS account_id, MAX(transactions.transaction_date) AS last_date
${accountsOf}
GROUP BY user_accounts.id`;

export interface BalancePoint {
  /** `YYYY-MM-DD`. */
  readonly date: string;
  readonly balanceMinor: bigint;
}

export interface HistoryWindow {
  readonly currency: string;
  /** The first point's date: the balance at the end of that day. */
  readonly startDate: string;
  /** The last point's date. */
  readonly endDate: string;
  readonly includeArchived: boolean;
}

/**
 * Every account's daily balance in the currency, as `netWorthHistory` builds the total: a point at
 * `startDate`, one per day with a change, and one at `endDate`. An account with no entries is a flat
 * line at zero. Keyed by account id.
 */
export async function accountHistories(client: ReportClient, accountIds: readonly string[], window: HistoryWindow): Promise<ReadonlyMap<string, readonly BalancePoint[]>> {
  assertCurrencyCode(window.currency);
  assertDateRange(window.startDate, window.endDate);
  const query = queryOf(client);
  const archived = window.includeArchived ? 1 : 0;
  const [starts, changes] = await Promise.all([
    query(accountStartingBalancesSql, [window.currency, archived, window.startDate]),
    query(accountDailyChangesSql, [window.currency, archived, window.startDate, window.endDate]),
  ]);
  const startOf = new Map(starts.map((row) => [String(row.account_id), BigInt(row.balance_minor as number | bigint)]));
  const changesOf = new Map<string, { date: string; change: bigint }[]>();
  for (const row of changes) {
    const id = String(row.account_id);
    const list = changesOf.get(id) ?? [];
    list.push({ date: String(row.local_date), change: BigInt(row.change_minor as number | bigint) });
    changesOf.set(id, list);
  }

  return new Map(
    accountIds.map((id) => {
      let running = startOf.get(id) ?? 0n;
      const points: BalancePoint[] = [{ date: window.startDate, balanceMinor: running }];
      for (const { date, change } of changesOf.get(id) ?? []) {
        running = checkedSum([running, change]);
        points.push({ date, balanceMinor: running });
      }
      if (points[points.length - 1]?.date !== window.endDate) {
        points.push({ date: window.endDate, balanceMinor: running });
      }

      return [id, points];
    }),
  );
}

/** Each account's latest transaction date in the currency, keyed by account id; absent without transactions. */
export async function accountLastDates(client: ReportClient, currency: string, includeArchived: boolean): Promise<ReadonlyMap<string, string>> {
  assertCurrencyCode(currency);
  const rows = await queryOf(client)(accountLastDatesSql, [currency, includeArchived ? 1 : 0]);

  return new Map(rows.map((row) => [String(row.account_id), String(row.last_date)]));
}

/** `date` moved back by `days` days, as a string (UTC arithmetic, no time zone). */
export function daysBefore(date: string, days: number): string {
  const ms = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) - days * 86_400_000;
  const at = new Date(ms);

  return `${String(at.getUTCFullYear()).padStart(4, "0")}-${String(at.getUTCMonth() + 1).padStart(2, "0")}-${String(at.getUTCDate()).padStart(2, "0")}`;
}

// ---- This month's money in and out ----

export interface MonthInOut {
  readonly inMinor: bigint;
  readonly outMinor: bigint;
}

/**
 * This month in and out from `accountMonthlyStats`: a credit card or a loan counts payments in and
 * charges out; any other account counts income in and spending (refunds subtract) out.
 */
export function inOutOf(type: AccountType, stats: { readonly incomeMinor: number | bigint; readonly spendingMinor: number | bigint; readonly chargeMinor: number | bigint; readonly paymentMinor: number | bigint }): MonthInOut {
  return type === "credit_card" || type === "loan"
    ? { inMinor: BigInt(stats.paymentMinor), outMinor: BigInt(stats.chargeMinor) }
    : { inMinor: BigInt(stats.incomeMinor), outMinor: BigInt(stats.spendingMinor) };
}

// ---- The page ----

/** How far back each row's line goes. */
export const lineDays = 90;

export interface AccountDetail extends AccountRow {
  /** The phone's default account (`user_accounts.is_default`). */
  readonly isDefault: boolean;
  readonly lastDate: string | null;
  readonly month: MonthInOut;
  /** The balance over the last `lineDays` days, ending today. */
  readonly line: readonly BalancePoint[];
  readonly archived: boolean;
}

export interface AccountsPage {
  readonly groups: readonly AccountGroup<AccountDetail>[];
  /** Archived accounts in the currency, for "Show archived (N)". */
  readonly archived: readonly AccountDetail[];
  readonly assetsMinor: bigint;
  readonly debtsMinor: bigint;
  /** Net worth: the sum of the open accounts' balances. */
  readonly netWorthMinor: bigint;
  readonly whereMoneyIs: readonly { readonly type: AccountType; readonly balanceMinor: bigint }[];
}

function toRow(account: AccountBalance): AccountRow {
  return { id: account.id, name: account.name, type: account.type, balanceMinor: BigInt(account.balanceMinor) };
}

/** Everything the Accounts page lists for one currency; `today` is `YYYY-MM-DD`. */
export async function loadAccountsPage(client: ReportClient, currency: string, today: string): Promise<AccountsPage> {
  const [open, all] = await Promise.all([runReport(client, "accountBalances", { includeArchived: false }), runReport(client, "accountBalances", { includeArchived: true })]);
  const openIds = new Set(open.map((account) => account.id));
  const inCurrency = all.filter((account) => account.currency === currency);
  const month = today.slice(0, 7);
  const monthEnd = `${addMonths(month, 1)}-01`;
  const window: HistoryWindow = { currency, startDate: daysBefore(today, lineDays), endDate: today, includeArchived: true };
  const [lines, lastDates, defaults, stats] = await Promise.all([
    accountHistories(
      client,
      inCurrency.map((account) => account.id),
      window,
    ),
    accountLastDates(client, currency, true),
    queryOf(client)("SELECT id FROM user_accounts WHERE is_default = 1").then((rows) => new Set(rows.map((r) => String(r.id)))),
    Promise.all(inCurrency.map((account) => runReport(client, "accountMonthlyStats", { accountId: account.id, monthStart: `${month}-01`, monthEndExclusive: monthEnd }))),
  ]);
  const details = inCurrency.map((account, index): AccountDetail => {
    const row = toRow(account);

    return {
      ...row,
      isDefault: defaults.has(account.id),
      lastDate: lastDates.get(account.id) ?? null,
      month: inOutOf(account.type, stats[index]!),
      line: lines.get(account.id) ?? [],
      archived: !openIds.has(account.id),
    };
  });
  const shown = details.filter((account) => !account.archived);
  const totals = assetsAndDebts(shown);

  return {
    groups: groupAccounts(shown),
    archived: details.filter((account) => account.archived),
    ...totals,
    netWorthMinor: checkedSum([totals.assetsMinor, totals.debtsMinor]),
    whereMoneyIs: positiveByType(shown),
  };
}

/** One account for the Transactions header (R13), or null when no open or archived account has the id. */
export async function loadAccountSummary(client: ReportClient, accountId: string, today: string): Promise<(AccountDetail & { readonly currency: string }) | null> {
  const all = await runReport(client, "accountBalances", { includeArchived: true });
  const account = all.find((candidate) => candidate.id === accountId);
  if (account === undefined) {
    return null;
  }
  const month = today.slice(0, 7);
  const [open, lines, lastDates, defaults, stats] = await Promise.all([
    runReport(client, "accountBalances", { includeArchived: false }),
    accountHistories(client, [accountId], { currency: account.currency, startDate: daysBefore(today, lineDays), endDate: today, includeArchived: true }),
    accountLastDates(client, account.currency, true),
    queryOf(client)("SELECT id FROM user_accounts WHERE is_default = 1 AND id = ?", [accountId]),
    runReport(client, "accountMonthlyStats", { accountId, monthStart: `${month}-01`, monthEndExclusive: `${addMonths(month, 1)}-01` }),
  ]);

  return {
    ...toRow(account),
    currency: account.currency,
    isDefault: defaults.length > 0,
    lastDate: lastDates.get(accountId) ?? null,
    month: inOutOf(account.type, stats),
    line: lines.get(accountId) ?? [],
    archived: !open.some((candidate) => candidate.id === accountId),
  };
}
