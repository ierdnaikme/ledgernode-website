// The running balance of Transactions filtered to one account. When the
// only constraint is the route's account chip and the list is newest first, each row shows the
// account's balance after that transaction: the current balance minus the account's own amounts of
// every newer row. The own amount is the transaction's net on the account's ledger account (debits
// add, credits subtract, as `accountBalances` sums), so an incoming transfer adds what arrived.
// BigInt within signed 64-bit (trap T5).
import { queryOf } from "../entry/choices";
import { checkedSum } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import type { DatePreset, Filter, QuickType, SortChoice } from "./filters";

/** Each row's balance after it: `balance` minus the deltas of every row above it. */
export function runningBalances(balance: bigint, deltas: readonly bigint[]): readonly bigint[] {
  const out: bigint[] = [];
  let running = balance;
  for (const delta of deltas) {
    out.push(running);
    running = checkedSum([running, -delta]);
  }

  return out;
}

export interface ListState {
  readonly filters: readonly Filter[];
  readonly types: readonly QuickType[];
  readonly period: DatePreset | null;
  readonly search: string;
  readonly sort: SortChoice;
}

/**
 * The account whose running balance the list shows, or null. Exactly the route's one account chip,
 * newest first, and nothing else: no other filter, no search, no type or period chip.
 */
export function runningBalanceAccount(state: ListState): string | null {
  const [only, ...rest] = state.filters;
  if (only === undefined || rest.length > 0 || only.fromRoute !== true || only.field !== "account" || only.values.length !== 1) {
    return null;
  }
  if (state.types.length > 0 || state.period !== null || state.search.trim() !== "") {
    return null;
  }
  if (state.sort.key !== "date" || state.sort.direction !== "descending") {
    return null;
  }

  return only.values[0] ?? null;
}

/** Each transaction's net on one user account's ledger account. Argument: the account id. */
export const ownAmountsSql = `
SELECT ledger_entries.transaction_id AS transaction_id,
       SUM(CASE ledger_entries.side WHEN 'debit' THEN ledger_entries.amount_minor ELSE -ledger_entries.amount_minor END) AS amount_minor
FROM ledger_entries
JOIN ledger_accounts
    ON ledger_accounts.id = ledger_entries.ledger_account_id
WHERE ledger_accounts.kind = 'user_account'
    AND ledger_accounts.user_account_id = ?
GROUP BY ledger_entries.transaction_id`;

export async function ownAmounts(client: ReportClient, accountId: string): Promise<ReadonlyMap<string, bigint>> {
  const rows = await queryOf(client)(ownAmountsSql, [accountId]);

  return new Map(rows.map((row) => [String(row.transaction_id), BigInt(row.amount_minor as number | bigint)]));
}

/** The running balance of each listed row (ids newest first), keyed by transaction id. */
export async function loadRunningBalances(client: ReportClient, accountId: string, ids: readonly string[]): Promise<ReadonlyMap<string, bigint>> {
  const [balances, amounts] = await Promise.all([runReport(client, "accountBalances", { includeArchived: true }), ownAmounts(client, accountId)]);
  const balance = balances.find((account) => account.id === accountId);
  if (balance === undefined) {
    return new Map();
  }
  const values = runningBalances(
    BigInt(balance.balanceMinor),
    ids.map((id) => amounts.get(id) ?? 0n),
  );

  return new Map(ids.map((id, index) => [id, values[index]!]));
}
