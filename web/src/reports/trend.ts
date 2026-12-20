// ln-web's OWN helper, not ported from Swift: folds `trendLedgerActivity` rows into net amounts per
// (category, month) with checked 64-bit arithmetic. Spending is debit - credit on an
// expense_category account (a refund credit reduces it); income is credit - debit on an
// income_category account. The M18 views chart these.
import { ColumnError, type Int } from "./columns";
import { ReportOverflowError } from "./errors";
import type { TrendLedgerActivity } from "./trendReports";

export interface TrendNet {
  readonly categoryID: string;
  readonly ledgerAccountKind: "expense_category" | "income_category";
  readonly month: string;
  readonly netMinor: Int;
}

export const int64Min = -(2n ** 63n);
export const int64Max = 2n ** 63n - 1n;

export function toInt(value: bigint): Int {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

/**
 * One result per (category, kind, month), in order of first appearance (the SQL orders by month,
 * then category). Throws `ReportOverflowError` if any running net leaves the signed 64-bit range,
 * and `ColumnError` for a side or kind the ledger cannot hold.
 */
export function foldTrendActivity(rows: readonly TrendLedgerActivity[]): readonly TrendNet[] {
  const nets = new Map<string, { row: Omit<TrendNet, "netMinor">; net: bigint }>();
  for (const row of rows) {
    if (row.ledgerAccountKind !== "expense_category" && row.ledgerAccountKind !== "income_category") {
      throw new ColumnError(`invalid ledger account kind: ${row.ledgerAccountKind}`);
    }
    if (row.side !== "debit" && row.side !== "credit") {
      throw new ColumnError(`invalid ledger entry side: ${row.side}`);
    }
    const positiveSide = row.ledgerAccountKind === "expense_category" ? "debit" : "credit";
    const amount = BigInt(row.amountMinor);
    const key = JSON.stringify([row.categoryID, row.ledgerAccountKind, row.month]);
    const entry = nets.get(key) ?? {
      row: { categoryID: row.categoryID, ledgerAccountKind: row.ledgerAccountKind, month: row.month },
      net: 0n,
    };
    entry.net += row.side === positiveSide ? amount : -amount;
    if (entry.net < int64Min || entry.net > int64Max) {
      throw new ReportOverflowError();
    }
    nets.set(key, entry);
  }

  return [...nets.values()].map(({ row, net }) => ({ ...row, netMinor: toInt(net) }));
}
