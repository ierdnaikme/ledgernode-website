// A bulk action becomes one item per eligible row. Each item is an
// ordinary update, deletion or review answer built from that row of the mirror, exactly as a single
// edit would be; rows that cannot take the action are skipped with the reason the list shows. No
// window, no document.

import { type Choices, type PayeeDraft, type Query, cleanText } from "../entry/entryModel";
import type { MessageKey } from "../i18n/i18n";
import { type MirrorRow, buildDelete, buildUpdate } from "../inbox/changes";
import { baseFromRow } from "../edit/groups";
import type { PendingChange } from "../inbox/pending";
import { type ChangeProposal, type Fields, encodeChange } from "../spec/changes";
import { maxProposalBytes } from "../spec/inbox";
import { maxNote, maxPayeeName, maxTags } from "../spec/proposal";
import { type BulkAction, type BulkItem, categoryKind, rowBlocker } from "./bulkEligibility";

export type BulkParams =
  | { readonly action: "editCategory"; readonly categoryId: string }
  | { readonly action: "editPayee"; readonly payee: PayeeDraft }
  | { readonly action: "editDate"; readonly date: string }
  | { readonly action: "editNotes"; readonly mode: "append" | "replace" | "clear"; readonly text: string }
  | { readonly action: "addTag" | "removeTag"; readonly tagId: string }
  | { readonly action: "delete" };

/** A selected row as the bulk model needs it. */
export interface BulkRow {
  readonly item: BulkItem;
  readonly row: MirrorRow;
  /** The account's balance start date: a date before it is refused (as the phone's save path does). */
  readonly balanceStartDate: string;
}

export interface Skipped {
  readonly id: string;
  readonly reason: MessageKey;
}

export type BulkPlan =
  | { readonly ok: true; readonly items: readonly { readonly id: string; readonly change: ChangeProposal }[]; readonly skipped: readonly Skipped[] }
  | { readonly ok: false; readonly message: MessageKey };

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const optText = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : 0);
const optNum = (v: unknown): number | null => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : null);

/** The selected rows, their legs and tags, and the facts the rules need, in a few queries. */
export async function loadBulkRows(query: Query, ids: readonly string[]): Promise<BulkRow[]> {
  const out: BulkRow[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const slice = ids.slice(i, i + 200);
    const marks = slice.map(() => "?").join(",");
    const rows = await query(
      `SELECT t.id, t.type, t.transaction_date, t.amount_minor, t.currency, t.account_id, t.to_account_id, t.to_amount_minor,
              t.to_currency, t.category_id, t.payee_id, t.note, t.semantic_revision, a.balance_start_date,
              (a.is_archived = 1 OR COALESCE(b.is_archived, 0) = 1) AS archived
       FROM transactions t
       JOIN user_accounts a ON a.id = t.account_id
       LEFT JOIN user_accounts b ON b.id = t.to_account_id
       WHERE t.id IN (${marks})`,
      slice,
    );
    const legs = await query(
      `SELECT transaction_id, amount_minor, category_id, note FROM transaction_split_legs WHERE transaction_id IN (${marks}) ORDER BY transaction_id, line_order`,
      slice,
    );
    const tags = await query(`SELECT transaction_id, tag_id FROM transaction_tags WHERE transaction_id IN (${marks}) ORDER BY tag_id`, slice);
    for (const r of rows) {
      const id = text(r["id"]);
      const rowLegs = legs.filter((l) => l["transaction_id"] === id);
      const row: MirrorRow = {
        transaction: {
          id,
          type: text(r["type"]),
          transaction_date: text(r["transaction_date"]),
          amount_minor: num(r["amount_minor"]),
          currency: text(r["currency"]),
          account_id: text(r["account_id"]),
          to_account_id: optText(r["to_account_id"]),
          to_amount_minor: optNum(r["to_amount_minor"]),
          to_currency: optText(r["to_currency"]),
          category_id: optText(r["category_id"]),
          payee_id: optText(r["payee_id"]),
          note: optText(r["note"]),
          semantic_revision: num(r["semantic_revision"]),
        },
        legs: rowLegs.map((l) => ({ amount_minor: num(l["amount_minor"]), category_id: text(l["category_id"]), note: optText(l["note"]) })),
        tagIds: tags.filter((tg) => tg["transaction_id"] === id).map((tg) => text(tg["tag_id"])),
      };
      out.push({
        item: { id, type: row.transaction.type, currency: row.transaction.currency, isSplit: rowLegs.length > 0, accountArchived: num(r["archived"]) === 1 },
        row,
        balanceStartDate: text(r["balance_start_date"]),
      });
    }
  }
  // In the order the rows were selected.
  const byId = new Map(out.map((r) => [r.item.id, r]));

  return ids.flatMap((id) => {
    const found = byId.get(id);

    return found === undefined ? [] : [found];
  });
}

/** Checks what the action needs before looking at any row; null when it is fine. */
function checkParams(params: BulkParams, choices: Choices, today: string): MessageKey | null {
  switch (params.action) {
    case "editCategory":
      return choices.categories.some((c) => c.id === params.categoryId) ? null : "entry.error.category";
    case "editPayee":
      if (params.payee.kind === "existing") {
        const id = params.payee.id;

        return choices.payees.some((p) => p.id === id) ? null : "entry.error.payee";
      }
      if (params.payee.kind === "new") {
        const name = cleanText(params.payee.name, maxPayeeName);

        return name === false || name === null ? "entry.error.payeeName" : null;
      }

      return "entry.error.payee";
    case "editDate":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date) || Number.isNaN(Date.parse(`${params.date}T00:00:00Z`))) {
        return "entry.error.date";
      }

      return params.date > today ? "entry.error.dateFuture" : null;
    case "editNotes": {
      if (params.mode === "clear") {
        return null;
      }
      const note = cleanText(params.text, maxNote);

      return note === false || note === null ? "entry.error.note" : null;
    }
    case "addTag":
    case "removeTag":
      return choices.tags.some((tg) => tg.id === params.tagId) ? null : "entry.error.tags";
    case "delete":
      return null;
  }
}

/** The new note for a row; false when it would be too long or otherwise not allowed. */
export function noteAfter(existing: string | null, mode: "append" | "replace" | "clear", value: string): string | null | false {
  if (mode === "clear") {
    return null;
  }
  const note = cleanText(value, maxNote);
  if (note === false || note === null) {
    return false;
  }
  if (mode === "replace" || existing === null || existing.trim() === "") {
    return note;
  }
  // Joined with " · ", as the phone's own bulk note does (ledgernode a26f7e53, statement notes).
  const joined = cleanText(`${existing} · ${note}`, maxNote);

  return joined === null ? false : joined;
}

/** The groups one row's change sets, or the reason it is skipped. */
function fieldsFor(params: Exclude<BulkParams, { action: "delete" }>, bulk: BulkRow, choices: Choices): Fields | MessageKey {
  const row = bulk.row;
  const tx = row.transaction;
  switch (params.action) {
    case "editCategory": {
      if (tx.category_id === params.categoryId) {
        return "bulk.skip.noChange";
      }
      const money = baseFromRow(row, ["money"]).money!;

      return { money: { ...money, category_id: params.categoryId } };
    }
    case "editPayee": {
      const money = baseFromRow(row, ["money"]).money!;
      if (params.payee.kind === "existing") {
        const now = tx.payee_id === null ? null : (choices.payeeTargets.get(tx.payee_id) ?? tx.payee_id);
        if (now === params.payee.id) {
          return "bulk.skip.noChange";
        }

        return { money: { ...money, payee_id: params.payee.id, payee_name: null } };
      }
      if (params.payee.kind === "new") {
        const name = cleanText(params.payee.name, maxPayeeName);

        return name === false || name === null ? "entry.error.payeeName" : { money: { ...money, payee_id: null, payee_name: name } };
      }

      return "entry.error.payee";
    }
    case "editDate":
      if (tx.transaction_date === params.date) {
        return "bulk.skip.noChange";
      }
      if (params.date < bulk.balanceStartDate) {
        return "entry.error.dateBeforeStart";
      }

      return { date: params.date };
    case "editNotes": {
      const note = noteAfter(tx.note, params.mode, params.text);
      if (note === false) {
        return "entry.error.note";
      }

      return note === tx.note ? "bulk.skip.noChange" : { note: { note } };
    }
    case "addTag":
      if (row.tagIds.includes(params.tagId)) {
        return "bulk.skip.noChange";
      }
      if (row.tagIds.length >= maxTags) {
        return "entry.error.tags";
      }

      return { tags: [...row.tagIds, params.tagId].sort() };
    case "removeTag":
      return row.tagIds.includes(params.tagId) ? { tags: row.tagIds.filter((id) => id !== params.tagId) } : "bulk.skip.noChange";
  }
}

/**
 * One item per eligible row, in the selected order, and the rows skipped with their reasons. A row
 * that already has a change of the same kind waiting is skipped too (E11): its waiting change is
 * edited from the row itself.
 */
export function planBulk(params: BulkParams, rows: readonly BulkRow[], choices: Choices, today: string, pending: readonly PendingChange[]): BulkPlan {
  const problem = checkParams(params, choices, today);
  if (problem !== null) {
    return { ok: false, message: problem };
  }
  const action: BulkAction = params.action;
  const wanted =
    params.action === "editCategory" ? (categoryKind(choices.categories.find((c) => c.id === params.categoryId)?.kind ?? "") ?? undefined) : undefined;
  const waitingKind = params.action === "delete" ? "delete" : "update";
  const items: { id: string; change: ChangeProposal }[] = [];
  const skipped: Skipped[] = [];
  for (const bulk of rows) {
    const id = bulk.item.id;
    const blocked = rowBlocker(action, bulk.item, wanted);
    if (blocked !== null) {
      skipped.push({ id, reason: blocked });
      continue;
    }
    if (pending.some((p) => p.transactionId === id && p.kind === waitingKind)) {
      skipped.push({ id, reason: "bulk.skip.waiting" });
      continue;
    }
    if (params.action === "delete") {
      items.push({ id, change: buildDelete(bulk.row) });
      continue;
    }
    const fields = fieldsFor(params, bulk, choices);
    if (typeof fields === "string") {
      skipped.push({ id, reason: fields });
      continue;
    }
    const change = buildUpdate(bulk.row, fields);
    if (encodeChange(change).length > maxProposalBytes) {
      skipped.push({ id, reason: "edit.error.tooLarge" });
      continue;
    }
    items.push({ id, change });
  }

  return { ok: true, items, skipped };
}

/** The skipped rows counted by reason, for the summary ("3 skipped: split transactions"). */
export function skippedByReason(skipped: readonly Skipped[]): { reason: MessageKey; count: number }[] {
  const counts = new Map<MessageKey, number>();
  for (const s of skipped) {
    counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  }

  return [...counts].map(([reason, count]) => ({ reason, count }));
}
