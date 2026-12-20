// The likely twins of a possible duplicate: a port of LedgerNode's
// DuplicateTransactionDetector one-day rule (`passesHardFilters` and `matches`, Parser/
// DuplicateTransactionDetector.swift). They are only displayed, never sent. No window, no document.

import type { Query } from "../entry/entryModel";

/** DuplicateTransactionRule.dayWindow. */
export const dayWindow = 1;

/** What the rule compares on a transaction. */
export interface TwinKey {
  readonly id: string;
  readonly type: string;
  readonly date: string;
  readonly accountId: string;
  readonly currency: string;
  readonly amountMinor: number;
  readonly toAccountId: string | null;
  readonly toCurrency: string | null;
  readonly toAmountMinor: number | null;
  readonly payeeId: string | null;
  readonly categoryId: string | null;
  /** The split legs as "categoryId:amount" in category order, empty when not split. */
  readonly splitSignature: readonly string[];
}

export interface Twin {
  readonly id: string;
  readonly date: string;
  readonly payeeName: string | null;
  readonly categoryName: string | null;
  readonly signedMinor: number;
  readonly currency: string;
  readonly accountName: string;
  readonly note: string | null;
  readonly isSplit: boolean;
  /** `transactions.source`: manual, voice, csv_import, bank_import or connector_import (R17). */
  readonly source: string;
}

/** The fields the duplicate comparison shows, in order. */
export const comparedFields = ["date", "payee", "amount", "account", "category", "note", "source"] as const;

export type ComparedField = (typeof comparedFields)[number];

/** One side of the comparison: the review item or its twin, with the fields both have. */
export type Compared = Pick<Twin, "date" | "payeeName" | "categoryName" | "signedMinor" | "currency" | "accountName" | "note" | "isSplit" | "source">;

/** A field's value as the comparison sees it; two sides differ when these differ. */
export function fieldValue(side: Compared, field: ComparedField): string {
  switch (field) {
    case "date":
      return side.date;
    case "payee":
      return side.payeeName ?? "";
    case "amount":
      return `${String(side.signedMinor)} ${side.currency}`;
    case "account":
      return side.accountName;
    case "category":
      return side.isSplit ? "\u0000split" : (side.categoryName ?? "");
    case "note":
      return side.note ?? "";
    case "source":
      return side.source;
  }
}

/** The fields on which a transaction and its twin differ. */
export function differingFields(mine: Compared, twin: Compared): ReadonlySet<ComparedField> {
  return new Set(comparedFields.filter((field) => fieldValue(mine, field) !== fieldValue(twin, field)));
}

/** The ± one-day window as ISO dates (UTC arithmetic, as the Swift gregorian calendar in GMT). */
export function dateWindow(date: string): readonly [string, string] | null {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime())) {
    return null;
  }
  const shift = (days: number): string => new Date(parsed.getTime() + days * 86_400_000).toISOString().slice(0, 10);

  return [shift(-dayWindow), shift(dayWindow)];
}

/** passesHardFilters: type, account, currency, amount, the transfer members and the date window. */
export function passesHardFilters(key: TwinKey, other: TwinKey): boolean {
  if (other.amountMinor <= 0 || key.amountMinor <= 0) {
    return false;
  }
  switch (key.type) {
    case "expense":
    case "income":
    case "refund":
      if (other.type !== key.type || other.accountId !== key.accountId || other.currency !== key.currency || other.amountMinor !== key.amountMinor) {
        return false;
      }
      break;
    case "transfer":
      if (
        other.type !== "transfer" || other.accountId !== key.accountId || other.toAccountId !== key.toAccountId ||
        other.currency !== key.currency || other.toCurrency !== key.toCurrency || other.amountMinor !== key.amountMinor ||
        other.toAmountMinor !== key.toAmountMinor
      ) {
        return false;
      }
      break;
    default:
      return false;
  }
  const window = dateWindow(key.date);

  return window !== null && other.date >= window[0] && other.date <= window[1];
}

/** matches: the payee when both have one, else the split, else the category. */
export function matches(key: TwinKey, other: TwinKey): boolean {
  switch (key.type) {
    case "expense":
    case "income":
    case "refund":
      if (key.payeeId !== null && other.payeeId !== null) {
        return key.payeeId === other.payeeId;
      }
      if (key.splitSignature.length > 0) {
        return key.splitSignature.join("|") === other.splitSignature.join("|");
      }

      return key.categoryId !== null && key.categoryId === other.categoryId;
    case "transfer":
      return true;
    default:
      return false;
  }
}

/** The IDs of the transactions that look like the key's twins, among candidates. */
export function twinIds(key: TwinKey, candidates: readonly TwinKey[]): string[] {
  return candidates.filter((c) => c.id !== key.id && passesHardFilters(key, c) && matches(key, c)).map((c) => c.id);
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const optText = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : 0);
const optNum = (v: unknown): number | null => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : null);

/** The twins of one transaction, found in the mirror. */
export async function loadTwins(query: Query, key: TwinKey): Promise<Twin[]> {
  const window = dateWindow(key.date);
  if (window === null) {
    return [];
  }
  const rows = await query(
    `SELECT t.id, t.type, t.transaction_date, t.amount_minor, t.currency, t.account_id, a.name AS account_name, t.to_account_id,
            t.to_amount_minor, t.to_currency, t.payee_id, p.name AS payee_name, t.category_id, c.name AS category_name, t.note, t.source
     FROM transactions t
     JOIN user_accounts a ON a.id = t.account_id
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN payees p ON p.id = t.payee_id
     WHERE t.id <> ? AND t.type = ? AND t.account_id = ? AND t.currency = ? AND t.amount_minor = ? AND t.transaction_date BETWEEN ? AND ?`,
    [key.id, key.type, key.accountId, key.currency, key.amountMinor, window[0], window[1]],
  );
  if (rows.length === 0) {
    return [];
  }
  const legs = await query(
    `SELECT transaction_id, category_id, amount_minor FROM transaction_split_legs WHERE transaction_id IN (${rows.map(() => "?").join(",")}) ORDER BY transaction_id, category_id`,
    rows.map((r) => text(r["id"])),
  );
  const candidates: TwinKey[] = rows.map((r) => ({
    id: text(r["id"]),
    type: text(r["type"]),
    date: text(r["transaction_date"]),
    accountId: text(r["account_id"]),
    currency: text(r["currency"]),
    amountMinor: num(r["amount_minor"]),
    toAccountId: optText(r["to_account_id"]),
    toCurrency: optText(r["to_currency"]),
    toAmountMinor: optNum(r["to_amount_minor"]),
    payeeId: optText(r["payee_id"]),
    categoryId: optText(r["category_id"]),
    splitSignature: legs.filter((l) => l["transaction_id"] === r["id"]).map((l) => `${text(l["category_id"])}:${String(num(l["amount_minor"]))}`),
  }));
  const wanted = new Set(twinIds(key, candidates));

  return rows
    .filter((r) => wanted.has(text(r["id"])))
    .map((r) => {
      const type = text(r["type"]);
      const amount = num(r["amount_minor"]);

      return {
        id: text(r["id"]),
        date: text(r["transaction_date"]),
        payeeName: optText(r["payee_name"]),
        categoryName: optText(r["category_name"]),
        signedMinor: type === "expense" || type === "transfer" ? -amount : amount,
        currency: text(r["currency"]),
        accountName: text(r["account_name"]),
        note: optText(r["note"]),
        isSplit: legs.some((l) => l["transaction_id"] === r["id"]),
        source: text(r["source"]),
      };
    })
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? -1 : 1));
}

/** The key of a review item, with its split legs read from the mirror. */
export async function keyOf(
  query: Query,
  item: { id: string; type: string; date: string; accountId: string; currency: string; amountMinor: number; toAccountId: string | null; toCurrency: string | null; toAmountMinor: number | null; payeeId: string | null; categoryId: string | null },
): Promise<TwinKey> {
  const legs = await query("SELECT category_id, amount_minor FROM transaction_split_legs WHERE transaction_id = ? ORDER BY category_id", [item.id]);

  return {
    id: item.id,
    type: item.type,
    date: item.date,
    accountId: item.accountId,
    currency: item.currency,
    amountMinor: item.amountMinor,
    toAccountId: item.toAccountId,
    toCurrency: item.toCurrency,
    toAmountMinor: item.toAmountMinor,
    payeeId: item.payeeId,
    categoryId: item.categoryId,
    splitSignature: legs.map((l) => `${text(l["category_id"])}:${String(num(l["amount_minor"]))}`),
  };
}
