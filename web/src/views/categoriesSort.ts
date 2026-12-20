// The order of the category drill-down table.
import type { Int } from "../reports/columns";
import type { CategoryTransaction } from "../reports/registry";
import type { Direction, SortState } from "./sort";

export type TransactionSortKey = "date" | "payee" | "amount" | "note";

export const defaultTransactionSort: SortState<TransactionSortKey> = { key: "date", direction: "ascending" };

/** Amounts start largest first; text and dates start A to Z, oldest first. */
export function firstTransactionDirection(key: TransactionSortKey): Direction {
  return key === "amount" ? "descending" : "ascending";
}

function compareInt(a: Int, b: Int): number {
  const x = BigInt(a);
  const y = BigInt(b);

  return x < y ? -1 : x > y ? 1 : 0;
}

function compareText(collator: Intl.Collator, a: string | null, b: string | null): number {
  return collator.compare(a ?? "", b ?? "");
}

/**
 * Orders transactions by the chosen column. Empty payees and notes are always last, whichever the
 * direction. Ties go by date, then transaction id, both ascending, so the order is deterministic.
 */
export function compareTransactions(
  sort: SortState<TransactionSortKey>,
  language: string,
): (a: CategoryTransaction, b: CategoryTransaction) => number {
  const collator = new Intl.Collator(language, { sensitivity: "base", numeric: true });
  const sign = sort.direction === "ascending" ? 1 : -1;
  const text = (a: string | null, b: string | null): number => {
    const emptyA = a === null || a === "";
    const emptyB = b === null || b === "";
    if (emptyA || emptyB) {
      return emptyA === emptyB ? 0 : emptyA ? 1 : -1;
    }

    return sign * compareText(collator, a, b);
  };

  return (a, b) => {
    let order = 0;
    switch (sort.key) {
      case "amount":
        order = sign * compareInt(a.amountMinor, b.amountMinor);
        break;
      case "date":
        order = sign * (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
        break;
      case "payee":
        order = text(a.payeeName, b.payeeName);
        break;
      case "note":
        order = text(a.note, b.note);
        break;
    }
    if (order !== 0) {
      return order;
    }
    if (a.date !== b.date) {
      return a.date < b.date ? -1 : 1;
    }

    return a.transactionID < b.transactionID ? -1 : a.transactionID > b.transactionID ? 1 : 0;
  };
}
