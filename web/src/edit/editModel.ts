// The edit form's model, with no UI: a mirror row becomes
// form values, and the form values become `changes`. Only the groups that differ are checked by the
// create rules (entryModel.buildProposal with `only`), so an unchanged note that is too long today,
// or a tag archived since, never stops a recategorization. The result goes through decodeChange, the
// structural rules every reader shares. The phone is still the authority. No window, no document.

import type { MessageKey } from "../i18n/i18n";
import { type Choices, type EntryDraft, type EntryField, buildProposal, prefill } from "../entry/entryModel";
import { type ChangeProposal, type Fields, decodeChange, encodeChange } from "../spec/changes";
import { maxProposalBytes } from "../spec/inbox";
import type { Proposal, TransactionType } from "../spec/proposal";
import { type MirrorRow, NotChangeableError, buildUpdate } from "../inbox/changes";
import { type Eligibility, typeChangeAllowed } from "./eligibility";
import { type Group, changedGroups } from "./groups";

const rowTypes: ReadonlySet<string> = new Set(["expense", "income", "transfer", "refund"]);

/**
 * The form values of a row, as the form first shows them. A payee merged into another shows as its
 * target (as in the entry form); `base` keeps the ID as stored.
 */
export function draftFromRow(row: MirrorRow, choices: Choices): EntryDraft {
  const tx = row.transaction;
  if (!rowTypes.has(tx.type)) {
    throw new NotChangeableError(`a ${tx.type} transaction cannot be changed from the website`);
  }
  const proposal: Proposal = {
    kind: "transaction.create",
    v: 1,
    transaction: {
      account_id: tx.account_id,
      amount_minor: tx.amount_minor,
      category_id: tx.category_id,
      currency: tx.currency,
      note: tx.note,
      payee_id: tx.payee_id,
      payee_name: null,
      split_legs: row.legs.map((leg) => ({ amount_minor: leg.amount_minor, category_id: leg.category_id, note: leg.note })),
      tag_ids: [...row.tagIds],
      to_account_id: tx.to_account_id,
      to_amount_minor: tx.to_amount_minor,
      to_currency: tx.to_currency,
      transaction_date: tx.transaction_date,
      type: tx.type as TransactionType,
    },
  };

  return prefill(proposal, choices);
}

export type EditResult =
  | { readonly ok: true; readonly change: ChangeProposal; readonly groups: readonly Group[] }
  | { readonly ok: false; readonly field: EntryField; readonly message: MessageKey; readonly leg?: number };

/**
 * Checks the form values against the row and builds the update: `changes` holds the groups that
 * differ from `original` (the values the form first showed), `base` and the revision come from the row.
 */
export function buildChange(
  row: MirrorRow,
  original: EntryDraft,
  draft: EntryDraft,
  choices: Choices,
  today: string,
  limits?: Pick<Eligibility, "typeLocked" | "currencyLocked">,
): EditResult {
  const fail = (field: EntryField, message: MessageKey): EditResult => ({ ok: false, field, message });
  if (!typeChangeAllowed(original.type, draft.type)) {
    return fail("type", "edit.error.typeChange");
  }
  if (draft.type !== original.type && limits?.typeLocked) {
    return fail("type", limits.typeLocked);
  }
  const changed = changedGroups(original, draft, choices);
  if (changed.size === 0) {
    return fail("note", "edit.error.noChange");
  }
  if (changed.has("account") && limits?.currencyLocked) {
    const was = choices.accounts.find((a) => a.id === original.accountId);
    const now = choices.accounts.find((a) => a.id === draft.accountId);
    if (was?.currency !== now?.currency) {
      return fail("account", limits.currencyLocked);
    }
  }

  const built = buildProposal(draft, choices, today, changed);
  if (!built.ok) {
    return built;
  }
  const tx = built.proposal.transaction;
  const fields: Fields = {};
  if (changed.has("date")) {
    fields.date = tx.transaction_date;
  }
  if (changed.has("account")) {
    fields.account = { account_id: tx.account_id, currency: tx.currency };
  }
  if (changed.has("money")) {
    fields.money = {
      type: tx.type,
      amount_minor: tx.amount_minor,
      category_id: tx.category_id,
      split_legs: tx.split_legs,
      payee_id: tx.payee_id,
      payee_name: tx.payee_name,
      to_account_id: tx.to_account_id,
      to_amount_minor: tx.to_amount_minor,
      to_currency: tx.to_currency,
    };
  }
  if (changed.has("note")) {
    fields.note = { note: tx.note };
  }
  if (changed.has("tags")) {
    fields.tags = tx.tag_ids;
  }

  let change: ChangeProposal;
  try {
    change = buildUpdate(row, fields);
  } catch (error) {
    if (error instanceof NotChangeableError) {
      return fail("type", "edit.blocked.type");
    }
    throw error;
  }
  const bytes = encodeChange(change);
  if (bytes.length > maxProposalBytes) {
    return fail("split", "edit.error.tooLarge");
  }
  try {
    decodeChange(bytes);
  } catch {
    return fail("type", "entry.error.invalid");
  }

  return { ok: true, change, groups: [...changed] };
}
