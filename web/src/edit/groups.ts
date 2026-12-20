// The groups of an update and the difference between two sets of form
// values. An update sends whole groups: date; account (with currency); money (type, amount, category
// or split, payee, the transfer members); note; tags. This file says which groups two drafts differ in;
// editModel.ts checks and builds them, and inbox/changes.ts reads `base` from the mirror row. No
// window, no document.

import { entryAmount } from "../entry/amount";
import type { Choices, EntryDraft, Group, PayeeDraft } from "../entry/entryModel";
import { baseFor, type MirrorRow } from "../inbox/changes";
import type { Fields } from "../spec/changes";

export type { Group } from "../entry/entryModel";

/** The groups in the order the form shows them. */
export const allGroups: readonly Group[] = ["date", "account", "money", "note", "tags"];

/** `base` for a set of groups, read from the mirror row: payee IDs as stored, never resolved. */
export function baseFromRow(row: MirrorRow, groups: Iterable<Group>): Fields {
  const wanted = new Set(groups);
  const shell: Fields = {};
  if (wanted.has("date")) {
    shell.date = "";
  }
  if (wanted.has("account")) {
    shell.account = { account_id: "", currency: "" };
  }
  if (wanted.has("money")) {
    shell.money = {
      type: "expense", amount_minor: 0, category_id: null, split_legs: [], payee_id: null, payee_name: null,
      to_account_id: null, to_amount_minor: null, to_currency: null,
    };
  }
  if (wanted.has("note")) {
    shell.note = { note: null };
  }
  if (wanted.has("tags")) {
    shell.tags = [];
  }

  return baseFor(row, shell);
}

const edgeWhiteSpace = /^\p{White_Space}+|\p{White_Space}+$/gu;
const clean = (value: string): string => value.normalize("NFC").replace(edgeWhiteSpace, "");

export function payeeKey(payee: PayeeDraft): string {
  return payee.kind === "existing" ? `id:${payee.id}` : payee.kind === "new" ? `name:${clean(payee.name)}` : "none";
}

/** A typed amount as its minor units when it parses, so "12,50" and "12.50" are one value. */
export function amountKey(value: string, accountId: string | null, choices: Choices): string {
  const account = choices.accounts.find((a) => a.id === accountId);
  const minor = account === undefined ? null : entryAmount(value, account.currency);

  return minor === null ? `raw:${clean(value)}` : `minor:${minor}`;
}

function moneyKey(draft: EntryDraft, choices: Choices): string {
  return JSON.stringify([
    draft.type,
    amountKey(draft.amount, draft.accountId, choices),
    draft.categoryId,
    draft.split.map((leg) => [leg.categoryId, amountKey(leg.amount, draft.accountId, choices), clean(leg.note)]),
    draft.type === "transfer" ? null : payeeKey(draft.payee),
    draft.toAccountId,
    draft.toAccountId === null ? "" : amountKey(draft.toAmount, draft.toAccountId, choices),
  ]);
}

/**
 * The groups in which two drafts differ. `before` is the row as the form first showed it. Text is
 * compared as it will be sent (NFC, trimmed), amounts as minor units and tags as sets. An account
 * change alone sends the account group alone (the vectors' valid-update-account); the phone checks
 * the merged transaction.
 */
export function changedGroups(before: EntryDraft, after: EntryDraft, choices: Choices): Set<Group> {
  const changed = new Set<Group>();
  if (before.date !== after.date) {
    changed.add("date");
  }
  if (before.accountId !== after.accountId) {
    changed.add("account");
  }
  if (moneyKey(before, choices) !== moneyKey(after, choices)) {
    changed.add("money");
  }
  if (clean(before.note) !== clean(after.note)) {
    changed.add("note");
  }
  const was = [...before.tagIds].sort().join("\n");
  const now = [...after.tagIds].sort().join("\n");
  if (was !== now) {
    changed.add("tags");
  }

  return changed;
}
