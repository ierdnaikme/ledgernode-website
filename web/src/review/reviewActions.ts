// The website's answers to a review reason, as items for the outbox.
// Picking a category, a payee or a date is an update built exactly as a bulk edit of that one row is;
// "No payee needed", "Date is right" and "Not a duplicate" are review answers. A deletion goes through
// the same dialog as in the list. No window, no document.

import { loadBulkRows, planBulk } from "../bulk/bulkModel";
import type { Choices, PayeeDraft, Query } from "../entry/entryModel";
import type { MessageKey } from "../i18n/i18n";
import { buildReview } from "../inbox/changes";
import type { PendingChange } from "../inbox/pending";
import type { ChangeProposal } from "../spec/changes";
import { dismissibleReasons } from "../spec/changes";

export type Answer =
  | { readonly kind: "category"; readonly categoryId: string }
  | { readonly kind: "payee"; readonly payee: PayeeDraft }
  | { readonly kind: "date"; readonly date: string }
  | { readonly kind: "dismiss"; readonly reason: string };

export type Planned = { readonly ok: true; readonly change: ChangeProposal } | { readonly ok: false; readonly message: MessageKey };

/** The reasons a review answer can dismiss: the phone's dismissible ones minus the collision (E8). */
export function dismissible(reason: string): boolean {
  return (dismissibleReasons as readonly string[]).includes(reason);
}

/** The item for one answer on one transaction, or the message that says why there is none. */
export async function planAnswer(
  query: Query,
  id: string,
  answer: Answer,
  choices: Choices,
  today: string,
  pending: readonly PendingChange[],
): Promise<Planned> {
  if (answer.kind === "dismiss") {
    if (!dismissible(answer.reason)) {
      return { ok: false, message: "review.noAnswer" };
    }
    if (pending.some((p) => p.transactionId === id && p.kind === "review")) {
      return { ok: false, message: "review.waiting" };
    }

    return { ok: true, change: buildReview(id, [answer.reason]) };
  }
  const rows = await loadBulkRows(query, [id]);
  const plan = planBulk(
    answer.kind === "category"
      ? { action: "editCategory", categoryId: answer.categoryId }
      : answer.kind === "payee"
        ? { action: "editPayee", payee: answer.payee }
        : { action: "editDate", date: answer.date },
    rows,
    choices,
    today,
    pending,
  );
  if (!plan.ok) {
    return { ok: false, message: plan.message };
  }
  const item = plan.items[0];
  if (item === undefined) {
    return { ok: false, message: plan.skipped[0]?.reason ?? "edit.gone" };
  }

  return { ok: true, change: item.change };
}
