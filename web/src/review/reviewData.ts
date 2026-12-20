// The data of the Needs Review view: the transactions with an
// active review reason, grouped by reason, with the counts. Dismissed reasons are not shown. A reason
// the website does not know is kept, and shown generically with no action (trap 18). No window, no
// document.

import type { Query } from "../entry/entryModel";
import { type MessageKey, t } from "../i18n/i18n";

/** The reasons the website answers or names, in the order the view shows them. */
export const knownReasons = [
  "uncategorized",
  "suggested_new_category",
  "missing_payee",
  "low_confidence_date",
  "possible_duplicate",
  "possible_reconciled_transfer_collision",
] as const;

export type KnownReason = (typeof knownReasons)[number];

export function isKnownReason(reason: string): reason is KnownReason {
  return (knownReasons as readonly string[]).includes(reason);
}

/** One transaction with one active reason. */
export interface ReviewItem {
  readonly id: string;
  readonly reason: string;
  readonly type: string;
  readonly date: string;
  readonly signedMinor: number;
  readonly amountMinor: number;
  readonly currency: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly toAccountId: string | null;
  readonly toAmountMinor: number | null;
  readonly toCurrency: string | null;
  readonly payeeId: string | null;
  readonly payeeName: string | null;
  readonly categoryId: string | null;
  readonly categoryName: string | null;
  readonly note: string | null;
  readonly isSplit: boolean;
  /** `transactions.source` (R17's "Added from"). */
  readonly source: string;
}

export interface ReviewGroup {
  readonly reason: string;
  readonly known: boolean;
  readonly count: number;
  readonly items: readonly ReviewItem[];
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const optText = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : 0);
const optNum = (v: unknown): number | null => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : null);

function orderOf(reason: string): number {
  const i = (knownReasons as readonly string[]).indexOf(reason);

  return i === -1 ? knownReasons.length : i;
}

/** Every active reason joined with its transaction, grouped; known reasons first, then the rest by name. */
export async function loadReview(query: Query): Promise<ReviewGroup[]> {
  const rows = await query(
    `SELECT r.reason, t.id, t.type, t.transaction_date, t.amount_minor, t.currency, t.account_id, a.name AS account_name,
            t.to_account_id, t.to_amount_minor, t.to_currency, t.payee_id, p.name AS payee_name, t.category_id, c.name AS category_name, t.note, t.source,
            EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id) AS is_split
     FROM transaction_review_reasons r
     JOIN transactions t ON t.id = r.transaction_id
     JOIN user_accounts a ON a.id = t.account_id
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN payees p ON p.id = t.payee_id
     WHERE r.status = 'active'
     ORDER BY t.transaction_date DESC, t.id`,
  );
  const byReason = new Map<string, ReviewItem[]>();
  for (const r of rows) {
    const type = text(r["type"]);
    const amount = num(r["amount_minor"]);
    const item: ReviewItem = {
      id: text(r["id"]),
      reason: text(r["reason"]),
      type,
      date: text(r["transaction_date"]),
      amountMinor: amount,
      signedMinor: type === "expense" || type === "transfer" ? -amount : amount,
      currency: text(r["currency"]),
      accountId: text(r["account_id"]),
      accountName: text(r["account_name"]),
      toAccountId: optText(r["to_account_id"]),
      toAmountMinor: optNum(r["to_amount_minor"]),
      toCurrency: optText(r["to_currency"]),
      payeeId: optText(r["payee_id"]),
      payeeName: optText(r["payee_name"]),
      categoryId: optText(r["category_id"]),
      categoryName: optText(r["category_name"]),
      note: optText(r["note"]),
      isSplit: num(r["is_split"]) === 1,
      source: text(r["source"]),
    };
    const list = byReason.get(item.reason) ?? [];
    list.push(item);
    byReason.set(item.reason, list);
  }

  return [...byReason]
    .map(([reason, items]) => ({ reason, known: isKnownReason(reason), count: items.length, items }))
    .sort((a, b) => orderOf(a.reason) - orderOf(b.reason) || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
}

const reasonKeys = {
  uncategorized: "review.reason.uncategorized",
  suggested_new_category: "review.reason.suggested_new_category",
  missing_payee: "review.reason.missing_payee",
  low_confidence_date: "review.reason.low_confidence_date",
  possible_duplicate: "review.reason.possible_duplicate",
  possible_reconciled_transfer_collision: "review.reason.possible_reconciled_transfer_collision",
} as const satisfies Record<KnownReason, MessageKey>;

/** A Needs review list row's id, and the route's `item` parameter: the reason key and the transaction id. */
export function reviewItemId(reason: string, transactionId: string): string {
  return `${reason}.${transactionId}`;
}

/** The heading of a reason: in words, or "Needs review" for a reason this website does not know. */
export function reasonTitle(reason: string): string {
  return isKnownReason(reason) ? t(reasonKeys[reason]) : t("review.reason.other");
}

const hintKeys = {
  uncategorized: "quick.reviewHint.category",
  suggested_new_category: "quick.reviewHint.category",
  missing_payee: "quick.reviewHint.payee",
  low_confidence_date: "quick.reviewHint.date",
  possible_duplicate: "quick.reviewHint.duplicate",
  possible_reconciled_transfer_collision: "review.checkOnPhone",
} as const satisfies Record<KnownReason, MessageKey>;

/** The hint under a reason in the palette's banner. */
export function reviewHintKey(reason: string): MessageKey {
  return isKnownReason(reason) ? hintKeys[reason] : "review.checkOnPhone";
}

/** The flagged transactions (each once): the tab's count is these minus the ones with a waiting change or answer. */
export async function reviewIds(query: Query): Promise<string[]> {
  const rows = await query("SELECT DISTINCT transaction_id AS id FROM transaction_review_reasons WHERE status = 'active'");

  return rows.map((r) => text(r["id"]));
}
