// The choices Needs review offers first. They are hints: picking one sends the
// same proposal as the picker (`planAnswer`), and nothing is filed automatically.
//
// - A category answer leads with the category used most often for the payee in the last 12 months,
//   counting only that payee's transactions of the same type without an active review reason, and
//   says how often ("3 of 3"). The payee's other categories follow, then the categories used most in
//   the last 90 days.
// - A missing payee offers the payees most used with the transaction's category in the last 90 days.
// - A date that may be wrong offers its own day ("Date is right") and the two days on each side.
//
// Website-only queries (RD7), through `queryOf(client)`. Dates are strings (trap T5). No window, no
// document.
import { type Choices, type Query, categoriesFor } from "../entry/entryModel";
import type { TransactionType } from "../spec/proposal";
import { addDays } from "../quick/words";
import type { ReviewItem } from "./reviewData";

/** At most this many large choices; "Another …" opens the full picker. */
export const hintLimit = 4;

export interface CategoryHints {
  /** The payee's usual category, with how many of its counted transactions used it. */
  readonly usual: { readonly categoryId: string; readonly count: number; readonly total: number } | null;
  /** The large choices, usual first; never the transaction's own category or a system category. */
  readonly choices: readonly string[];
}

export interface PayeeHint {
  readonly payeeId: string;
  /** How many transactions in the category used this payee in the last 90 days. */
  readonly count: number;
}

const unflagged = `NOT EXISTS (SELECT 1 FROM transaction_review_reasons r WHERE r.transaction_id = t.id AND r.status = 'active')
  AND NOT EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)`;

/** The same day one year before `today` (a string; "2026-02-29" style days compare fine). */
export function yearBefore(today: string): string {
  return `${String(Number(today.slice(0, 4)) - 1).padStart(4, "0")}${today.slice(4)}`;
}

const count = (value: unknown): number => (typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : 0);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Every payee id that stands for the same active payee as `payeeId` (itself and the payees merged into it). */
function samePayee(payeeId: string, choices: Choices): string[] {
  const target = choices.payeeTargets.get(payeeId) ?? payeeId;
  const ids = [...choices.payeeTargets].filter(([, to]) => to === target).map(([from]) => from);

  return ids.includes(payeeId) ? ids : [...ids, payeeId];
}

export async function categoryHints(query: Query, item: ReviewItem, choices: Choices, today: string): Promise<CategoryHints> {
  const offered = new Set(
    categoriesFor(item.type as TransactionType, choices)
      .filter((c) => c.systemRole === null)
      .map((c) => c.id),
  );
  const usable = (id: string): boolean => offered.has(id) && id !== item.categoryId;
  let usual: CategoryHints["usual"] = null;
  const ranked: string[] = [];
  if (item.payeeId !== null) {
    const payees = samePayee(item.payeeId, choices);
    const rows = await query(
      `SELECT t.category_id AS id, COUNT(*) AS n FROM transactions t
       WHERE t.payee_id IN (${payees.map(() => "?").join(",")}) AND t.type = ? AND t.id <> ?
         AND t.transaction_date > ? AND t.transaction_date <= ? AND ${unflagged}
       GROUP BY t.category_id ORDER BY n DESC, t.category_id`,
      [...payees, item.type, item.id, yearBefore(today), today],
    );
    const total = rows.reduce((sum, r) => sum + count(r["n"]), 0);
    const top = rows[0];
    if (top !== undefined && usable(text(top["id"]))) {
      usual = { categoryId: text(top["id"]), count: count(top["n"]), total };
    }
    ranked.push(...rows.map((r) => text(r["id"])));
  }
  const recent = await query(
    `SELECT t.category_id AS id, COUNT(*) AS n FROM transactions t
     WHERE t.type = ? AND t.category_id IS NOT NULL AND t.transaction_date > ? AND t.transaction_date <= ? AND ${unflagged}
     GROUP BY t.category_id ORDER BY n DESC, t.category_id`,
    [item.type, addDays(today, -90), today],
  );
  ranked.push(...recent.map((r) => text(r["id"])));
  const picked: string[] = usual === null ? [] : [usual.categoryId];
  for (const id of ranked) {
    if (picked.length >= hintLimit) {
      break;
    }
    if (usable(id) && !picked.includes(id)) {
      picked.push(id);
    }
  }

  return { usual, choices: picked };
}

export async function payeeHints(query: Query, item: ReviewItem, choices: Choices, today: string): Promise<readonly PayeeHint[]> {
  if (item.categoryId === null) {
    return [];
  }
  const rows = await query(
    `SELECT t.payee_id AS id, COUNT(*) AS n FROM transactions t
     WHERE t.category_id = ? AND t.payee_id IS NOT NULL AND t.id <> ?
       AND t.transaction_date > ? AND t.transaction_date <= ? AND ${unflagged}
     GROUP BY t.payee_id ORDER BY n DESC, t.payee_id`,
    [item.categoryId, item.id, addDays(today, -90), today],
  );
  // Merged payees count toward the payee they stand for now; only active payees are offered.
  const active = new Set(choices.payees.map((p) => p.id));
  const counts = new Map<string, number>();
  for (const r of rows) {
    const id = choices.payeeTargets.get(text(r["id"])) ?? text(r["id"]);
    if (active.has(id)) {
      counts.set(id, (counts.get(id) ?? 0) + count(r["n"]));
    }
  }

  return [...counts]
    .map(([payeeId, n]) => ({ payeeId, count: n }))
    .sort((a, b) => b.count - a.count || (a.payeeId < b.payeeId ? -1 : a.payeeId > b.payeeId ? 1 : 0))
    .slice(0, hintLimit);
}

/** The transaction's own day and the two days on each side, oldest first, never after `today`. */
export function dateChoices(date: string, today: string): readonly string[] {
  return [-2, -1, 0, 1, 2].map((n) => addDays(date, n)).filter((day) => day <= today);
}
