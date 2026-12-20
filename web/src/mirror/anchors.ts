// Recomputes the anchors from the loaded mirror with ln-web's own SQL (mirror.md section 6, not
// ported Swift) and compares them with the ones the phone shipped. A mismatch is a banner, not an
// envelope error (decided item 24). The comparison is as sets: every missing, extra or different
// row is a mismatch. No window, no document.

import type { SqlValue } from "../db/protocol";
import type { Anchors } from "../spec/mirror";

/** The part of a database handle that anchors need. */
export interface AnchorQueries {
  query(sql: string, params?: readonly SqlValue[]): Promise<{ readonly rows: readonly (readonly SqlValue[])[] }>;
}

/** The balance sheet value of one account row. */
export interface AccountValue {
  currency: string;
  balanceMinor: number;
}

/**
 * An account whose shipped row and recomputed row differ. `expected` is what the phone shipped and
 * `actual` is what ln-web recomputed from the rows; null means that side has no row for the account.
 */
export interface AccountMismatch {
  kind: "account";
  accountId: string;
  expected: AccountValue | null;
  actual: AccountValue | null;
}

/** A category and month, within a currency, whose shipped and recomputed net differ. */
export interface CategoryMismatch {
  kind: "category";
  categoryId: string;
  currency: string;
  month: string;
  expected: number | null;
  actual: number | null;
}

export type AnchorMismatch = AccountMismatch | CategoryMismatch;

/**
 * One row per user account, archived ones included: debits minus credits over the entries of the
 * account's `user_account` ledger account, over all dates.
 */
const accountBalancesSql = `
SELECT ua.id, ua.currency, COALESCE(SUM(CASE le.side WHEN 'debit' THEN le.amount_minor ELSE -le.amount_minor END), 0)
FROM user_accounts ua
LEFT JOIN ledger_accounts la ON la.user_account_id = ua.id AND la.kind = 'user_account'
LEFT JOIN ledger_entries le ON le.ledger_account_id = la.id
GROUP BY ua.id, ua.currency
`;

/**
 * One row per category ledger account and month (of the four) with at least one entry: debits minus
 * credits for an expense category, credits minus debits for an income category.
 */
const categoryMonthsSql = `
SELECT la.category_id, la.currency, substr(t.transaction_date, 1, 7) AS month,
       SUM(CASE WHEN (le.side = 'debit') = (la.kind = 'expense_category') THEN le.amount_minor ELSE -le.amount_minor END)
FROM ledger_entries le
JOIN ledger_accounts la ON la.id = le.ledger_account_id
JOIN transactions t ON t.id = le.transaction_id
WHERE la.kind IN ('expense_category', 'income_category')
  AND substr(t.transaction_date, 1, 7) IN (?, ?, ?, ?)
GROUP BY la.category_id, la.currency, month
`;

/** SQLite hands back a bigint beyond 2^53; Number() of it still cannot equal a shipped safe integer. */
function integer(value: SqlValue | undefined): number {
  return Number(value);
}

/** Recomputes the anchors for the months the phone shipped. The 1.0 tables must be loaded. */
export async function computeAnchors(db: AnchorQueries, months: readonly string[]): Promise<Anchors> {
  const accounts = await db.query(accountBalancesSql);
  const categories = await db.query(categoryMonthsSql, months);

  return {
    months: [...months],
    account_balances: accounts.rows
      .map((row) => ({ account_id: String(row[0]), balance_minor: integer(row[2]), currency: String(row[1]) }))
      .sort((a, b) => compare(a.account_id, b.account_id)),
    category_months: categories.rows
      .map((row) => ({ category_id: String(row[0]), currency: String(row[1]), month: String(row[2]), net_minor: integer(row[3]) }))
      .sort((a, b) => compare(a.category_id, b.category_id) || compare(a.currency, b.currency) || compare(a.month, b.month)),
  };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compares shipped and recomputed anchors as sets. The result is sorted, so it is deterministic. */
export function compareAnchors(shipped: Anchors, computed: Anchors): AnchorMismatch[] {
  const out: AnchorMismatch[] = [];

  const shippedAccounts = new Map(shipped.account_balances.map((r) => [r.account_id, r]));
  const computedAccounts = new Map(computed.account_balances.map((r) => [r.account_id, r]));
  for (const id of new Set([...shippedAccounts.keys(), ...computedAccounts.keys()])) {
    const a = shippedAccounts.get(id);
    const b = computedAccounts.get(id);
    if (a === undefined || b === undefined || a.balance_minor !== b.balance_minor || a.currency !== b.currency) {
      out.push({
        kind: "account",
        accountId: id,
        expected: a === undefined ? null : { currency: a.currency, balanceMinor: a.balance_minor },
        actual: b === undefined ? null : { currency: b.currency, balanceMinor: b.balance_minor },
      });
    }
  }

  const key = (r: { category_id: string; currency: string; month: string }): string =>
    JSON.stringify([r.category_id, r.currency, r.month]);
  const shippedCategories = new Map(shipped.category_months.map((r) => [key(r), r]));
  const computedCategories = new Map(computed.category_months.map((r) => [key(r), r]));
  for (const k of new Set([...shippedCategories.keys(), ...computedCategories.keys()])) {
    const a = shippedCategories.get(k);
    const b = computedCategories.get(k);
    if (a === undefined || b === undefined || a.net_minor !== b.net_minor) {
      const row = (a ?? b)!;
      out.push({
        kind: "category",
        categoryId: row.category_id,
        currency: row.currency,
        month: row.month,
        expected: a === undefined ? null : a.net_minor,
        actual: b === undefined ? null : b.net_minor,
      });
    }
  }

  return out.sort((a, b) => {
    if (a.kind !== b.kind) {
      return compare(a.kind, b.kind);
    }
    if (a.kind === "account" && b.kind === "account") {
      return compare(a.accountId, b.accountId);
    }
    const c = a as CategoryMismatch;
    const d = b as CategoryMismatch;

    return compare(c.categoryId, d.categoryId) || compare(c.currency, d.currency) || compare(c.month, d.month);
  });
}

/** Recomputes and compares: the mismatches of one loaded mirror. */
export async function checkAnchors(db: AnchorQueries, shipped: Anchors): Promise<AnchorMismatch[]> {
  return compareAnchors(shipped, await computeAnchors(db, shipped.months));
}
