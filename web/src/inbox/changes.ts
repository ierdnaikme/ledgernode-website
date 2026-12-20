// Builds an update, a deletion or a review answer from a row of the mirror. `base` is read from the row: it holds exactly the groups of `changes`, with the values
// the mirror shows, and `base_semantic_revision` is the row's revision. The proposal is then checked
// by the structural rules (spec/changes.ts decodeChange) when the worker queues it. The caller says
// what to change; nothing here decides what is eligible (M10a). No window, no document.

import type { Leg, TransactionType } from "../spec/proposal";
import type { ChangeProposal, Delete, Fields, Review, Update } from "../spec/changes";

/** The columns of a `transactions` row that a base can hold, as the mirror carries them. */
export interface MirrorTransaction {
  id: string;
  type: string;
  transaction_date: string;
  amount_minor: number;
  currency: string;
  account_id: string;
  to_account_id: string | null;
  to_amount_minor: number | null;
  to_currency: string | null;
  category_id: string | null;
  payee_id: string | null;
  note: string | null;
  semantic_revision: number;
}

/** A transaction as the mirror holds it: its row, its split legs in line order, and its tag IDs. */
export interface MirrorRow {
  transaction: MirrorTransaction;
  legs: readonly Leg[];
  tagIds: readonly string[];
}

const changeableTypes: ReadonlySet<string> = new Set(["expense", "income", "transfer", "refund"]);

/** Not every row can be named by a proposal: balance adjustments and opening balances cannot. */
export class NotChangeableError extends Error {
  override name = "NotChangeableError";
}

function checkType(type: string): TransactionType {
  if (!changeableTypes.has(type)) {
    throw new NotChangeableError(`a ${type} transaction cannot be changed from the website`);
  }

  return type as TransactionType;
}

/**
 * The `base` for a set of groups: the same groups as `changes`, read from the row. `payee_name` is
 * always null in a base, because a stored transaction has no new-payee name.
 */
export function baseFor(row: MirrorRow, groups: Fields): Fields {
  const tx = row.transaction;
  const base: Fields = {};
  if (groups.date !== undefined) {
    base.date = tx.transaction_date;
  }
  if (groups.account !== undefined) {
    base.account = { account_id: tx.account_id, currency: tx.currency };
  }
  if (groups.money !== undefined) {
    base.money = {
      type: checkType(tx.type),
      amount_minor: tx.amount_minor,
      category_id: tx.category_id,
      split_legs: row.legs.map((leg) => ({ amount_minor: leg.amount_minor, category_id: leg.category_id, note: leg.note })),
      payee_id: tx.payee_id,
      payee_name: null,
      to_account_id: tx.to_account_id,
      to_amount_minor: tx.to_amount_minor,
      to_currency: tx.to_currency,
    };
  }
  if (groups.note !== undefined) {
    base.note = { note: tx.note };
  }
  if (groups.tags !== undefined) {
    base.tags = [...row.tagIds];
  }

  return base;
}

/** An update of the groups in `changes`, based on the row. */
export function buildUpdate(row: MirrorRow, changes: Fields): ChangeProposal {
  checkType(row.transaction.type);
  const update: Update = {
    transaction_id: row.transaction.id,
    base_semantic_revision: row.transaction.semantic_revision,
    base: baseFor(row, changes),
    changes,
  };

  return { type: "update", update };
}

/** A deletion of the row's transaction (whole: a combined transfer goes with both sides). */
export function buildDelete(row: MirrorRow): ChangeProposal {
  checkType(row.transaction.type);
  const remove: Delete = { transaction_id: row.transaction.id, base_semantic_revision: row.transaction.semantic_revision };

  return { type: "delete", delete: remove };
}

/** A review answer that dismisses the given reasons. */
export function buildReview(transactionId: string, dismiss: readonly string[]): ChangeProposal {
  const review: Review = { transaction_id: transactionId, dismiss: [...dismiss] };

  return { type: "review", review };
}
