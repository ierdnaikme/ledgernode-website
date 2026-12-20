// The word model of quick entry: which words a type's
// sentence has and in what order, the options each word offers, which words changed, and which
// word a refused field or an inbox reason points at. Pure: no window, no document. The palette
// (Q3) draws it; nothing here knows about Preact.

import { ledgerFold } from "../db/fold";
import { amountKey, changedGroups, payeeKey } from "../edit/groups";
import {
  type Choices,
  type EntryDraft,
  type EntryField,
  type NamedChoice,
  type PayeeDraft,
  accountsFor,
  categoriesFor,
  suggestCategory,
} from "../entry/entryModel";
import { formatDate } from "../i18n/format";
import { type MessageKey, type Part, parts, t } from "../i18n/i18n";
import type { TransactionType } from "../spec/proposal";
import type { Option } from "../ui/OptionList";

/** The words of a sentence. `tags` is the word of the tags line, below the sentence. */
export type Slot = "payee" | "category" | "account" | "toAccount" | "toAmount" | "date" | "tags";

/** Ids of the two special options the palette handles itself. */
export const createOptionId = "__create";
export const splitOptionId = "__split";

/** At most this many payees are listed. */
const shownPayees = 8;
/** Today, yesterday and the five days before. */
const shownDays = 7;

// ---- Payees ----

export function payeeText(value: PayeeDraft, payees: readonly NamedChoice[]): string {
  switch (value.kind) {
    case "existing":
      return payees.find((p) => p.id === value.id)?.name ?? "";
    case "new":
      return value.name;
    default:
      return "";
  }
}

/** The payees whose folded name contains the typed text (case, diacritics and width folded). */
export function matchPayees(payees: readonly NamedChoice[], typed: string): readonly NamedChoice[] {
  const needle = ledgerFold(typed.trim());
  if (needle === "") {
    return [];
  }

  return payees.filter((p) => ledgerFold(p.name).includes(needle)).slice(0, shownPayees);
}

// ---- The sentence ----

const sentenceKeys = {
  expense: "quick.sentence.expense",
  income: "quick.sentence.income",
  refund: "quick.sentence.refund",
  transfer: "quick.sentence.transfer",
} as const satisfies Record<TransactionType, MessageKey>;

const sentenceSlots: readonly Slot[] = ["payee", "category", "account", "toAccount", "toAmount", "date"];

/** The catalog template of a type's sentence. */
export function sentenceKey(type: TransactionType, twoCurrencies: boolean): MessageKey {
  return type === "transfer" && twoCurrencies ? "quick.sentence.transferRate" : sentenceKeys[type];
}

/** The template of a type's sentence as text runs and slots; throws when a translation drops or adds a slot (T8). */
export function sentenceParts(type: TransactionType, twoCurrencies: boolean): readonly Part[] {
  const wanted = type === "transfer" ? (twoCurrencies ? ["account", "toAccount", "toAmount", "date"] : ["account", "toAccount", "date"]) : ["payee", "category", "account", "date"];

  return parts(sentenceKey(type, twoCurrencies), wanted);
}

/** The words of a type's sentence, in the template's order (a translation may reorder them). */
export function slotsFor(type: TransactionType, twoCurrencies: boolean): readonly Slot[] {
  return sentenceParts(type, twoCurrencies)
    .filter((part) => part.kind === "slot")
    .map((part) => part.name as Slot)
    .filter((name) => sentenceSlots.includes(name));
}

/** The currency's symbol in the interface language ("€", "$"), or its code when Intl has none. */
export function currencySymbol(currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency }).formatToParts(0).find((part) => part.type === "currency")?.value ?? currency;
  } catch {
    return currency;
  }
}

/** Whether a transfer's two accounts have different currencies, so the amount received is asked. */
export function isCrossCurrency(draft: EntryDraft, choices: Choices): boolean {
  if (draft.type !== "transfer" || draft.toAccountId === null) {
    return false;
  }
  const from = choices.accounts.find((a) => a.id === draft.accountId);
  const to = choices.accounts.find((a) => a.id === draft.toAccountId);

  return from !== undefined && to !== undefined && from.currency !== to.currency;
}

/**
 * The word after `current`, or null after the last one (the note comes next). Words in `skip` are
 * passed over. A `current` that is not in `slots` yields the first word that is not skipped.
 */
export function nextSlot(slots: readonly Slot[], current: Slot | null, skip: ReadonlySet<Slot> = new Set()): Slot | null {
  const start = current === null ? 0 : slots.indexOf(current) + 1;

  return slots.slice(start).find((slot) => !skip.has(slot)) ?? null;
}

/** The word before `current`, or null before the first one (the amount comes before). */
export function previousSlot(slots: readonly Slot[], current: Slot, skip: ReadonlySet<Slot> = new Set()): Slot | null {
  const at = slots.indexOf(current);
  const before = at < 0 ? slots : slots.slice(0, at);

  return [...before].reverse().find((slot) => !skip.has(slot)) ?? null;
}

/**
 * The words to skip after the payee is chosen: when W12 fills the category with the payee's last
 * one, the category word is passed over and focus goes on to the account.
 */
export function skipAfterPayee(draft: EntryDraft, choices: Choices): ReadonlySet<Slot> {
  if (draft.payee.kind !== "existing" || draft.categoryId === null || draft.split.length > 0) {
    return new Set();
  }

  return suggestCategory(draft.payee.id, draft.type, choices) === draft.categoryId ? new Set<Slot>(["category"]) : new Set();
}

// ---- Mapping fields and reasons to words ----

const fieldSlots: Readonly<Record<EntryField, Slot | null>> = {
  type: null,
  date: "date",
  account: "account",
  payee: "payee",
  category: "category",
  split: "category",
  amount: null,
  toAccount: "toAccount",
  toAmount: "toAmount",
  note: null,
  tags: "tags",
};

/** The word a refused field belongs to; null for the type, the amount and the note, which are not words. */
export function slotOfField(field: EntryField): Slot | null {
  return fieldSlots[field];
}

const reasonSlots: Readonly<Record<string, Slot>> = {
  category_unavailable: "category",
  account_unavailable: "account",
  currency_mismatch: "account",
  payee_unavailable: "payee",
  tag_unavailable: "tags",
  date_invalid: "date",
  text_invalid: "payee",
};

/** The word an inbox reason points at (entry mode opens on it); null for any other reason. */
export function slotOfReason(reason: string): Slot | null {
  return Object.hasOwn(reasonSlots, reason) ? (reasonSlots[reason] ?? null) : null;
}

const reviewSlots: Readonly<Record<string, Slot>> = {
  uncategorized: "category",
  suggested_new_category: "category",
  missing_payee: "payee",
  low_confidence_date: "date",
};

/** The word a Needs Review reason is answered with (review mode opens on it); null when no word answers it. */
export function slotOfReview(reason: string): Slot | null {
  return Object.hasOwn(reviewSlots, reason) ? (reviewSlots[reason] ?? null) : null;
}

// ---- What changed ----

/**
 * The words whose value differs from the original, through the groups of edit/groups.ts: date,
 * account and tags are one word each; the money group is split into the words it holds (the amount
 * and the type are not words, so a change of only those marks none).
 */
export function changedSlots(original: EntryDraft, draft: EntryDraft, choices: Choices): ReadonlySet<Slot> {
  const slots = new Set<Slot>();
  const groups = changedGroups(original, draft, choices);
  if (groups.has("date")) {
    slots.add("date");
  }
  if (groups.has("account")) {
    slots.add("account");
  }
  if (groups.has("tags")) {
    slots.add("tags");
  }
  if (groups.has("money")) {
    if (original.type !== "transfer" && draft.type !== "transfer" && payeeKey(original.payee) !== payeeKey(draft.payee)) {
      slots.add("payee");
    }
    const legs = (d: EntryDraft): string => JSON.stringify(d.split.map((leg) => [leg.categoryId, amountKey(leg.amount, d.accountId, choices), leg.note.trim()]));
    if (original.categoryId !== draft.categoryId || legs(original) !== legs(draft)) {
      slots.add("category");
    }
    if (original.toAccountId !== draft.toAccountId) {
      slots.add("toAccount");
    }
    if (original.toAccountId !== null && draft.toAccountId !== null && amountKey(original.toAmount, original.toAccountId, choices) !== amountKey(draft.toAmount, draft.toAccountId, choices)) {
      slots.add("toAmount");
    }
  }

  return slots;
}

// ---- The words' text and options ----

/** What the text and options depend on besides the draft. */
export interface WordContext {
  /** The browser's local date, YYYY-MM-DD. */
  readonly today: string;
  /** The interface language, for dates. */
  readonly locale: string;
  /** What was typed into the active word, to filter its options. */
  readonly query?: string | undefined;
  /** The currency a receipt keeps (E6): only accounts in it are offered. */
  readonly lockedCurrency?: string | null | undefined;
}

/** The slot's name for "no {word}" and accessible names; the amount received names its currency. */
export function slotName(slot: Slot, currency = ""): string {
  switch (slot) {
    case "payee":
      return t("quick.word.payee");
    case "category":
      return t("quick.word.category");
    case "account":
      return t("quick.word.account");
    case "toAccount":
      return t("quick.word.toAccount");
    case "toAmount":
      return t("quick.word.toAmount", { currency });
    case "date":
      return t("quick.word.date");
    case "tags":
      return t("quick.word.tag");
  }
}

const nameOf = (list: readonly { readonly id: string; readonly name: string }[], id: string | null): string =>
  id === null ? "" : (list.find((item) => item.id === id)?.name ?? "");

/** The date as the word shows it: Today, Yesterday, or the medium date. */
export function dateText(date: string, today: string, locale: string): string {
  if (date === "") {
    return "";
  }
  if (date === today) {
    return t("quick.date.today");
  }
  if (date === addDays(today, -1)) {
    return t("quick.date.yesterday");
  }

  return formatDate(date, locale);
}

/** The text of a word for the draft; empty when it has no value (the palette shows "no {word}"). */
export function wordText(slot: Slot, draft: EntryDraft, choices: Choices, context: Pick<WordContext, "today" | "locale">): string {
  switch (slot) {
    case "payee":
      return payeeText(draft.payee, choices.payees);
    case "category":
      if (draft.split.length > 0) {
        return draft.split.length === 1 ? t("quick.word.split.one") : t("quick.word.split.other", { count: draft.split.length });
      }

      return nameOf(choices.categories, draft.categoryId);
    case "account":
      return nameOf(choices.accounts, draft.accountId);
    case "toAccount":
      return nameOf(choices.accounts, draft.toAccountId);
    case "toAmount":
      return draft.toAmount.trim();
    case "date":
      return dateText(draft.date, context.today, context.locale);
    case "tags":
      return draft.tagIds.map((id) => nameOf(choices.tags, id)).filter((name) => name !== "").join(", ");
  }
}

/** `YYYY-MM-DD` plus `days`, with no time zone involved. */
export function addDays(date: string, days: number): string {
  const moved = new Date(`${date}T00:00:00Z`);
  moved.setUTCDate(moved.getUTCDate() + days);

  return moved.toISOString().slice(0, 10);
}

function matches(query: string | undefined, label: string): boolean {
  const needle = ledgerFold((query ?? "").trim());

  return needle === "" || ledgerFold(label).includes(needle);
}

function payeeOptions(choices: Choices, query: string): readonly Option[] {
  const typed = query.trim();
  const found = typed === "" ? choices.payees.slice(0, shownPayees) : matchPayees(choices.payees, typed);
  const options: Option[] = found.map((p) => ({ id: p.id, label: p.name }));
  const exact = choices.payees.some((p) => ledgerFold(p.name) === ledgerFold(typed));
  if (typed !== "" && !exact) {
    options.push({ id: createOptionId, label: t("entry.payeeCreate", { name: typed }), create: true });
  }

  return options;
}

/** The options of a word, filtered by `context.query`. A word that is typed, not chosen (the amount received), has none. */
export function optionsFor(slot: Slot, draft: EntryDraft, choices: Choices, context: WordContext): readonly Option[] {
  const query = context.query ?? "";
  switch (slot) {
    case "payee":
      return payeeOptions(choices, query);
    case "category": {
      const options: Option[] = categoriesFor(draft.type, choices)
        .filter((c) => matches(query, c.name))
        .map((c) => ({ id: c.id, label: c.name, tint: c.tint }));
      if ((draft.type === "expense" || draft.type === "income") && matches(query, t("quick.options.split"))) {
        options.push({ id: splitOptionId, label: t("quick.options.split") });
      }

      return options;
    }
    case "account": {
      const locked = context.lockedCurrency ?? null;

      return accountsFor(draft.type, choices)
        .filter((a) => (locked === null || a.currency === locked) && a.id !== draft.toAccountId && matches(query, a.name))
        .map((a) => ({ id: a.id, label: a.name, meta: a.currency }));
    }
    case "toAccount":
      return accountsFor("transfer", choices)
        .filter((a) => a.id !== draft.accountId && matches(query, a.name))
        .map((a) => ({ id: a.id, label: a.name, meta: a.currency }));
    case "date":
      return Array.from({ length: shownDays }, (_, n) => addDays(context.today, -n)).map((date) => ({
        id: date,
        label: dateText(date, context.today, context.locale),
        meta: date === context.today || date === addDays(context.today, -1) ? formatDate(date, context.locale, "short") : undefined,
      }));
    case "tags":
      return choices.tags.filter((tag) => matches(query, tag.name)).map((tag) => ({ id: tag.id, label: tag.name }));
    case "toAmount":
      return [];
  }
}
