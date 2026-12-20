// What the website may change on one transaction, decided
// from the mirror alone. The phone checks every rule again. `eligibility` returns the message key that
// blocks the whole row, and the locks that stop only a type or currency change. No window, no
// document.

import type { SqlValue } from "../db/protocol";
import type { Query } from "../entry/entryModel";
import type { MessageKey } from "../i18n/i18n";
import { encodeChange } from "../spec/changes";
import { maxProposalBytes } from "../spec/inbox";
import type { TransactionType } from "../spec/proposal";
import { type MirrorRow, buildUpdate } from "../inbox/changes";
import { baseFromRow } from "./groups";

/** What the mirror says about a transaction beyond its own columns. */
export interface RowFacts {
  readonly row: MirrorRow;
  /** The account, or the account a transfer goes to, is archived (trap 16). */
  readonly accountArchived: boolean;
  /** The row's currency or to_currency differs from its account's currency in user_accounts (F-10). */
  readonly currencyMismatch?: boolean;
  readonly hasReceipt: boolean;
  /** For a refund: the expense it is linked to. */
  readonly linkedTransactionId: string | null;
  /** For an expense: how many refunds are linked to it. */
  readonly linkedRefunds: number;
}

export interface Eligibility {
  /** Non-null when the website offers no edit for this row. */
  readonly blocked: MessageKey | null;
  /** Non-null when the type may not change. */
  readonly typeLocked: MessageKey | null;
  /** Non-null when the account may change only to one in the same currency. */
  readonly currencyLocked: MessageKey | null;
}

/** The types the website can edit; balance adjustments and opening balances never. */
export const editableTypes: ReadonlySet<string> = new Set(["expense", "income", "transfer", "refund"]);

/** The types a transaction of this type may become: a transfer stays one and nothing becomes one. */
export function typesFor(type: string): readonly TransactionType[] {
  return type === "transfer" ? ["transfer"] : ["expense", "income", "refund"];
}

/** Whether a type change from one type to another is allowed at all (E6). */
export function typeChangeAllowed(from: string, to: string): boolean {
  return from === to || (typesFor(from).includes(to as TransactionType) && to !== "transfer" && from !== "transfer");
}

export function eligibility(facts: RowFacts): Eligibility {
  const tx = facts.row.transaction;
  const open: Eligibility = { blocked: null, typeLocked: null, currencyLocked: null };
  if (!editableTypes.has(tx.type)) {
    return { ...open, blocked: "edit.blocked.type" };
  }
  if (facts.accountArchived) {
    return { ...open, blocked: "edit.blocked.archived" };
  }
  if (facts.currencyMismatch) {
    return { ...open, blocked: "edit.blocked.currency" };
  }
  // Trap 20: the largest update a row can need is a new money group beside the old one.
  const money = baseFromRow(facts.row, ["money"]);
  if (encodeChange(buildUpdate(facts.row, money)).length > maxProposalBytes) {
    return { ...open, blocked: "edit.blocked.tooLarge" };
  }
  if (tx.type === "transfer") {
    return open;
  }
  if (tx.type === "expense" && facts.hasReceipt) {
    return { blocked: null, typeLocked: "edit.locked.receipt", currencyLocked: "edit.locked.receipt" };
  }
  if (tx.type === "expense" && facts.linkedRefunds > 0) {
    return { ...open, typeLocked: "edit.locked.refunds" };
  }
  if (tx.type === "refund" && facts.linkedTransactionId !== null) {
    return { ...open, typeLocked: "edit.locked.linkedRefund" };
  }

  return open;
}

const text = (value: SqlValue | undefined): string => (typeof value === "string" ? value : "");
const optionalText = (value: SqlValue | undefined): string | null => (typeof value === "string" ? value : null);
const optionalNumber = (value: SqlValue | undefined): number | null =>
  typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : null;

/** A transaction row, its split legs and tags, and the facts the rules need, from the loaded mirror. */
export async function loadRowFacts(query: Query, id: string): Promise<RowFacts | null> {
  const rows = await query(
    `SELECT id, type, transaction_date, amount_minor, currency, account_id, to_account_id, to_amount_minor, to_currency,
            category_id, payee_id, note, semantic_revision, linked_transaction_id
     FROM transactions WHERE id = ?`,
    [id],
  );
  const r = rows[0];
  if (r === undefined) {
    return null;
  }
  const legs = await query(
    "SELECT amount_minor, category_id, note FROM transaction_split_legs WHERE transaction_id = ? ORDER BY line_order",
    [id],
  );
  const tags = await query("SELECT tag_id FROM transaction_tags WHERE transaction_id = ? ORDER BY tag_id", [id]);
  const accountIds = [text(r["account_id"]), optionalText(r["to_account_id"])].filter((v): v is string => v !== null);
  const archived = await query(
    `SELECT COUNT(*) AS n FROM user_accounts WHERE is_archived = 1 AND id IN (${accountIds.map(() => "?").join(",")})`,
    accountIds,
  );
  const accounts = await query(
    `SELECT id, currency FROM user_accounts WHERE id IN (${accountIds.map(() => "?").join(",")})`,
    accountIds,
  );
  const currencyByAccount = new Map(accounts.map((a) => [text(a["id"]), text(a["currency"])]));
  const txCurrency = text(r["currency"]);
  const toAccountId = optionalText(r["to_account_id"]);
  const toCurrency = optionalText(r["to_currency"]);
  const accountCurrency = currencyByAccount.get(text(r["account_id"]));
  const toAccountCurrency = toAccountId === null ? undefined : currencyByAccount.get(toAccountId);
  const currencyMismatch =
    (accountCurrency !== undefined && accountCurrency !== txCurrency) ||
    (toAccountId !== null && toAccountCurrency !== undefined && toAccountCurrency !== (toCurrency ?? txCurrency));
  const receipts = await query("SELECT COUNT(*) AS n FROM receipts WHERE transaction_id = ?", [id]);
  const refunds = await query("SELECT COUNT(*) AS n FROM transactions WHERE linked_transaction_id = ?", [id]);
  const count = (rs: Record<string, SqlValue>[]): number => optionalNumber(rs[0]?.["n"]) ?? 0;

  return {
    row: {
      transaction: {
        id: text(r["id"]),
        type: text(r["type"]),
        transaction_date: text(r["transaction_date"]),
        amount_minor: optionalNumber(r["amount_minor"]) ?? 0,
        currency: txCurrency,
        account_id: text(r["account_id"]),
        to_account_id: toAccountId,
        to_amount_minor: optionalNumber(r["to_amount_minor"]),
        to_currency: toCurrency,
        category_id: optionalText(r["category_id"]),
        payee_id: optionalText(r["payee_id"]),
        note: optionalText(r["note"]),
        semantic_revision: optionalNumber(r["semantic_revision"]) ?? 0,
      },
      legs: legs.map((l) => ({ amount_minor: optionalNumber(l["amount_minor"]) ?? 0, category_id: text(l["category_id"]), note: optionalText(l["note"]) })),
      tagIds: tags.map((tg) => text(tg["tag_id"])),
    },
    accountArchived: count(archived) > 0,
    currencyMismatch,
    hasReceipt: count(receipts) > 0,
    linkedTransactionId: optionalText(r["linked_transaction_id"]),
    linkedRefunds: count(refunds),
  };
}
