// What a waiting change says in words: "Category:
// Dining → Groceries", grouped when identical, with the hint that the phone changed the transaction
// since the browser saw it. It also merges a waiting update over its row, for "Edit the waiting
// change". No window, no document.

import { language } from "../i18n/current";
import { formatDate, formatMoney } from "../i18n/format";
import { type MessageKey, t } from "../i18n/i18n";
import type { Choices, EntryDraft } from "../entry/entryModel";
import type { MirrorRow } from "../inbox/changes";
import type { ChangeProposal, Fields } from "../spec/changes";
import type { Leg } from "../spec/proposal";
import { draftFromRow } from "./editModel";

/** A row with the groups of `fields` written over it: what the transaction is once the change applies. */
export function applyFields(row: MirrorRow, fields: Fields): MirrorRow {
  const tx = { ...row.transaction };
  let legs: readonly Leg[] = row.legs;
  let tagIds: readonly string[] = row.tagIds;
  if (fields.date !== undefined) {
    tx.transaction_date = fields.date;
  }
  if (fields.account !== undefined) {
    tx.account_id = fields.account.account_id;
    tx.currency = fields.account.currency;
  }
  if (fields.money !== undefined) {
    const m = fields.money;
    tx.type = m.type;
    tx.amount_minor = m.amount_minor;
    tx.category_id = m.category_id;
    tx.payee_id = m.payee_id;
    tx.to_account_id = m.to_account_id;
    tx.to_amount_minor = m.to_amount_minor;
    tx.to_currency = m.to_currency;
    legs = m.split_legs;
  }
  if (fields.note !== undefined) {
    tx.note = fields.note.note;
  }
  if (fields.tags !== undefined) {
    tagIds = fields.tags;
  }

  return { transaction: tx, legs, tagIds };
}

/** The form values for "Edit the waiting change": the row with the waiting update over it. */
export function draftWithChange(row: MirrorRow, changes: Fields, choices: Choices): EntryDraft {
  const draft = draftFromRow(applyFields(row, changes), choices);
  const name = changes.money?.payee_name ?? null;

  return name === null ? draft : { ...draft, payee: { kind: "new", name } };
}

/** The names the descriptions use, from the mirror's choices. */
export interface Names {
  account(id: string | null): string;
  category(id: string | null): string;
  payee(id: string | null, name: string | null): string;
  tag(id: string): string;
}

export function namesFrom(choices: Choices): Names {
  const find = (list: readonly { id: string; name: string }[], id: string | null): string | undefined =>
    id === null ? undefined : list.find((item) => item.id === id)?.name;
  const none = t("describe.none");

  return {
    account: (id) => find(choices.accounts, id) ?? none,
    category: (id) => find(choices.categories, id) ?? none,
    payee: (id, name) => name ?? find(choices.payees, id === null ? null : (choices.payeeTargets.get(id) ?? id)) ?? none,
    tag: (id) => find(choices.tags, id) ?? id,
  };
}

const typeKeys = {
  expense: "entry.type.expense",
  income: "entry.type.income",
  refund: "entry.type.refund",
  transfer: "entry.type.transfer",
  opening_balance: "transactions.type.opening_balance",
  balance_adjustment: "transactions.type.balance_adjustment",
} as const satisfies Record<string, MessageKey>;

const typeText = (type: string): string => (type in typeKeys ? t(typeKeys[type as keyof typeof typeKeys]) : type);

const reviewKeys: Readonly<Record<string, MessageKey>> = {
  missing_payee: "describe.review.missing_payee",
  possible_duplicate: "describe.review.possible_duplicate",
  low_confidence_date: "describe.review.low_confidence_date",
};

/** One line of a description: what a member was (if known) and what it becomes. */
export interface Line {
  readonly label: string;
  readonly from: string | null;
  readonly to: string;
}

function categoryOf(fields: Fields["money"], names: Names): string {
  if (fields === undefined) {
    return "";
  }
  if (fields.split_legs.length > 0) {
    return t("describe.split", { count: fields.split_legs.length });
  }
  if (fields.type === "transfer") {
    return names.account(fields.to_account_id);
  }

  return names.category(fields.category_id);
}

/**
 * The lines of an update: one per member that differs between `base` and `changes`. `withFrom` false
 * leaves out the "from" side, for a group of identical changes to different transactions.
 */
export function updateLines(base: Fields, changes: Fields, names: Names, withFrom = true, rowCurrency: string | null = null): Line[] {
  const lines: Line[] = [];
  const add = (label: MessageKey, from: string, to: string): void => {
    if (from !== to || !withFrom) {
      lines.push({ label: t(label), from: withFrom ? from : null, to });
    }
  };
  if (changes.date !== undefined) {
    add("describe.date", base.date === undefined ? "" : formatDate(base.date, language), formatDate(changes.date, language));
  }
  if (changes.account !== undefined) {
    add("describe.account", names.account(base.account?.account_id ?? null), names.account(changes.account.account_id));
  }
  const b = base.money;
  const c = changes.money;
  if (c !== undefined) {
    if (b === undefined || b.type !== c.type) {
      add("describe.type", b === undefined ? "" : typeText(b.type), typeText(c.type));
    }
    if (b === undefined || b.amount_minor !== c.amount_minor || b.to_amount_minor !== c.to_amount_minor) {
      // The currency is in the account group, which an amount-only change does not carry: the row's.
      const currency = changes.account?.currency ?? base.account?.currency ?? rowCurrency;
      const money = (minor: number): string => (currency === null ? String(minor) : formatMoney(minor, currency, language));
      add("describe.amount", b === undefined ? "" : money(b.amount_minor), money(c.amount_minor));
    }
    add(c.type === "transfer" ? "describe.toAccount" : "describe.category", categoryOf(b, names), categoryOf(c, names));
    if (c.type !== "transfer") {
      add("describe.payee", b === undefined ? "" : names.payee(b.payee_id, b.payee_name), names.payee(c.payee_id, c.payee_name));
    }
  }
  if (changes.note !== undefined) {
    add("describe.note", base.note?.note ?? t("describe.none"), changes.note.note ?? t("describe.none"));
  }
  if (changes.tags !== undefined) {
    const list = (ids: readonly string[] | undefined): string => (ids === undefined || ids.length === 0 ? t("describe.none") : ids.map(names.tag).join(", "));
    add("describe.tags", list(base.tags), list(changes.tags));
  }

  return lines;
}

/** The transaction a change names, as the list shows it: payee or type, amount, date. */
export function rowTitle(row: MirrorRow, names: Names): string {
  const tx = row.transaction;
  const who = tx.type === "transfer" ? typeText(tx.type) : names.payee(tx.payee_id, null);

  return t("describe.row", {
    title: who === t("describe.none") ? typeText(tx.type) : who,
    amount: formatMoney(tx.amount_minor, tx.currency, language),
    date: formatDate(tx.transaction_date, language),
  });
}

/** What a change does, in words, for one transaction or for a group of identical ones. */
export function changeLines(change: ChangeProposal, names: Names, withFrom = true, rowCurrency: string | null = null): Line[] {
  switch (change.type) {
    case "update":
      return updateLines(change.update.base, change.update.changes, names, withFrom, rowCurrency);
    case "delete":
      return [{ label: t("describe.delete"), from: null, to: "" }];
    case "review":
      return change.review.dismiss.map((reason) => ({ label: t(reviewKeys[reason] ?? "describe.review.other"), from: null, to: "" }));
  }
}

/** Two changes that do the same thing to different transactions share this key (state aside). */
export function sameChangeKey(change: ChangeProposal): string {
  switch (change.type) {
    case "update":
      return `update:${JSON.stringify(change.update.changes)}`;
    case "delete":
      return "delete";
    case "review":
      return `review:${[...change.review.dismiss].sort().join(",")}`;
  }
}

/** The line as the waiting section prints it. */
export function lineText(line: Line): string {
  if (line.to === "") {
    return line.label;
  }

  return line.from === null ? t("describe.lineTo", { label: line.label, to: line.to }) : t("describe.line", { label: line.label, from: line.from, to: line.to });
}
