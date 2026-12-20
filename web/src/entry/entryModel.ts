// The entry form's model, with no UI: the choices it offers, fed from
// the mirror; the category a payee had last time (W12); and the checks before sending. The checks
// are every structural rule of spec/inbox.md part 2 and every ledger check of part 4 the browser
// can make from the mirror, so that an honest entry never comes back invalid unless the ledger
// changed meanwhile. The phone is still the authority and checks everything again. No window, no
// document.

import type { SqlParams, SqlValue } from "../db/protocol";
import { decimalString } from "../i18n/format";
import type { MessageKey } from "../i18n/i18n";
import { categoryIcons, categoryTints, lenient } from "../reports/reportingReports";
import { minorUnitExponent } from "../spec/exponents";
import {
  type Leg,
  type Proposal,
  type TransactionType,
  decodeProposal,
  encodeProposal,
  maxLegs,
  maxNote,
  maxPayeeName,
  maxTags,
  minLegs,
  proposalKind,
  proposalVersion,
  validText,
} from "../spec/proposal";
import { entryAmount } from "./amount";

export interface AccountChoice {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly currency: string;
  readonly isDefault: boolean;
  readonly balanceStartDate: string;
}

export interface CategoryChoice {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly systemRole: string | null;
  /** `tint_name` when it is one the app knows; an unknown name is null (QD10). */
  readonly tint: string | null;
  /** `icon_name` when it is one the app knows. */
  readonly icon: string | null;
}

export interface NamedChoice {
  readonly id: string;
  readonly name: string;
}

/** What the mirror offers the form. Only active rows; merged payees resolve to their targets. */
export interface Choices {
  readonly accounts: readonly AccountChoice[];
  readonly categories: readonly CategoryChoice[];
  readonly payees: readonly NamedChoice[];
  readonly tags: readonly NamedChoice[];
  /** Every payee ID the mirror holds, to the active payee it stands for now (itself, or its merge target). */
  readonly payeeTargets: ReadonlyMap<string, string>;
  /** `${payeeId}|${type}` to the category of that payee's newest unsplit transaction of that type. */
  readonly lastCategories: ReadonlyMap<string, string>;
}

export type Query = (sql: string, params?: SqlParams) => Promise<Record<string, SqlValue>[]>;

// The order of LedgerNode's ParserAccountType.displayOrder (Setup/AccountTypeRules.swift).
const accountTypeOrder: Readonly<Record<string, number>> = {
  checking: 0,
  savings: 1,
  cash: 2,
  property: 3,
  other: 4,
  credit_card: 5,
  loan: 6,
};

const text = (value: SqlValue | undefined): string => (typeof value === "string" ? value : "");
const optionalText = (value: SqlValue | undefined): string | null => (typeof value === "string" ? value : null);
const byName = <T extends { readonly name: string }>(a: T, b: T): number => a.name.localeCompare(b.name);

/** Reads the choices from the loaded mirror. */
export async function loadChoices(query: Query): Promise<Choices> {
  const accounts = (
    await query("SELECT id, name, type, currency, is_default, balance_start_date FROM user_accounts WHERE is_archived = 0")
  ).map((r) => ({
    id: text(r["id"]),
    name: text(r["name"]),
    type: text(r["type"]),
    currency: text(r["currency"]),
    isDefault: r["is_default"] === 1 || r["is_default"] === 1n,
    balanceStartDate: text(r["balance_start_date"]),
  }));
  accounts.sort(
    (a, b) =>
      Number(b.isDefault) - Number(a.isDefault) ||
      (accountTypeOrder[a.type] ?? 99) - (accountTypeOrder[b.type] ?? 99) ||
      byName(a, b),
  );
  const categories = (await query("SELECT id, name, kind, system_role, icon_name, tint_name FROM categories WHERE is_archived = 0")).map((r) => ({
    id: text(r["id"]),
    name: text(r["name"]),
    kind: text(r["kind"]),
    systemRole: optionalText(r["system_role"]),
    tint: lenient(categoryTints, optionalText(r["tint_name"])),
    icon: lenient(categoryIcons, optionalText(r["icon_name"])),
  }));
  // Uncategorized (a system role) goes last; the rest by name.
  categories.sort((a, b) => Number(a.systemRole !== null) - Number(b.systemRole !== null) || byName(a, b));

  const payeeRows = await query("SELECT id, name, deleted_at, merged_into_payee_id FROM payees");
  const byId = new Map(payeeRows.map((r) => [text(r["id"]), r]));
  const payeeTargets = new Map<string, string>();
  for (const id of byId.keys()) {
    // Follow merges to an active payee; a chain that ends deleted or loops resolves to nothing.
    let current: string | null = id;
    const seen = new Set<string>();
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const row = byId.get(current);
      if (row === undefined) {
        current = null;
      } else if (row["deleted_at"] === null) {
        payeeTargets.set(id, current);
        break;
      } else {
        current = optionalText(row["merged_into_payee_id"]);
      }
    }
  }
  const payees = payeeRows.filter((r) => r["deleted_at"] === null).map((r) => ({ id: text(r["id"]), name: text(r["name"]) }));
  payees.sort(byName);
  const tags = (await query("SELECT id, name FROM tags WHERE is_archived = 0")).map((r) => ({ id: text(r["id"]), name: text(r["name"]) }));
  tags.sort(byName);

  // W12: the category of each payee's newest unsplit transaction of each type, newest first.
  const lastCategories = new Map<string, string>();
  const history = await query(
    `SELECT t.payee_id, t.type, t.category_id FROM transactions t
     WHERE t.payee_id IS NOT NULL AND t.category_id IS NOT NULL AND t.type IN ('expense', 'income', 'refund')
       AND NOT EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)
     ORDER BY t.transaction_date DESC, t.created_at DESC, t.id DESC`,
  );
  for (const r of history) {
    const payee = payeeTargets.get(text(r["payee_id"]));
    const key = `${payee ?? ""}|${text(r["type"])}`;
    if (payee !== undefined && !lastCategories.has(key)) {
      lastCategories.set(key, text(r["category_id"]));
    }
  }

  return { accounts, categories, payees, tags, payeeTargets, lastCategories };
}

/** Whether a transaction type can use an account (TransactionSaveService+AccountTypeRules.swift). */
function accountAccepts(type: TransactionType, account: AccountChoice): boolean {
  return type === "transfer" || account.type !== "property";
}

/** The accounts a type can use, the default account first. */
export function accountsFor(type: TransactionType, choices: Choices): readonly AccountChoice[] {
  return choices.accounts.filter((a) => accountAccepts(type, a));
}

/** The category kind a type takes: expense categories for expense and refund, income for income. */
function categoryKind(type: TransactionType): string | null {
  return type === "income" ? "income" : type === "transfer" ? null : "expense";
}

/** The active categories of the type's kind, Uncategorized last; none for a transfer. */
export function categoriesFor(type: TransactionType, choices: Choices): readonly CategoryChoice[] {
  const kind = categoryKind(type);

  return kind === null ? [] : choices.categories.filter((c) => c.kind === kind);
}

/** W12: the category the payee had last time, when it is still offered for this type. */
export function suggestCategory(payeeId: string, type: TransactionType, choices: Choices): string | null {
  const payee = choices.payeeTargets.get(payeeId);
  const category = payee === undefined ? undefined : choices.lastCategories.get(`${payee}|${type}`);

  return category !== undefined && categoriesFor(type, choices).some((c) => c.id === category) ? category : null;
}

// ---- The draft and its checks ----

export type PayeeDraft = { readonly kind: "none" } | { readonly kind: "existing"; readonly id: string } | { readonly kind: "new"; readonly name: string };

export interface LegDraft {
  readonly categoryId: string;
  readonly amount: string;
  readonly note: string;
}

/** What the form holds: amounts and notes as typed. */
export interface EntryDraft {
  readonly type: TransactionType;
  readonly date: string;
  readonly accountId: string;
  readonly payee: PayeeDraft;
  /** The category, or null when the split holds it (or for a transfer). */
  readonly categoryId: string | null;
  /** Empty, or the legs of a split. */
  readonly split: readonly LegDraft[];
  readonly amount: string;
  readonly toAccountId: string | null;
  /** Asked only when the two accounts' currencies differ. */
  readonly toAmount: string;
  readonly note: string;
  readonly tagIds: readonly string[];
}

export type EntryField = "type" | "date" | "account" | "payee" | "category" | "split" | "amount" | "toAccount" | "toAmount" | "note" | "tags";

export type EntryResult =
  | { readonly ok: true; readonly proposal: Proposal }
  | { readonly ok: false; readonly field: EntryField; readonly message: MessageKey; readonly leg?: number };

/** The groups of an update. */
export type Group = "date" | "account" | "money" | "note" | "tags";

const isoDate = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const edgeWhiteSpace = /^\p{White_Space}+|\p{White_Space}+$/gu;
/**
 * Scalars the phone's financial-plain-text-v1 policy (ADR 0003) always removes and the spec's
 * cross-language rule does not list: the Arabic letter mark, LRM and RLM, and the interlinear
 * annotation characters. The policy's context rules (join controls, variation selectors, tag
 * characters outside RGI sequences) are left to the phone, so emoji keep working.
 */
const policyRemoves = /[؜‎‏￹-￻]/u;

/** A date the phone takes: a real Gregorian date. */
function validDate(date: string): boolean {
  if (!isoDate.test(date)) {
    return false;
  }
  const parsed = new Date(`${date}T00:00:00Z`);

  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date && date >= "0001-01-01";
}

/** Text as it will be sent: NFC, trimmed, null when empty. False when the phone would refuse it. */
export function cleanText(value: string, limit: number): string | null | false {
  const cleaned = value.normalize("NFC").replace(edgeWhiteSpace, "");
  if (cleaned === "") {
    return null;
  }

  return validText(cleaned, limit) && !policyRemoves.test(cleaned) ? cleaned : false;
}

/**
 * Checks a draft and builds the proposal, or names the first field that stops it and the message
 * to show under it. today is the browser's local date (YYYY-MM-DD): the phone refuses a date after
 * its own local today.
 *
 * `only` is for edits (edit/editModel.ts): the create rules then apply to the named groups alone, so an
 * unchanged long note or a tag that was archived since is not checked. The proposal returned is then
 * meaningful only in those groups, and the whole-proposal decode at the end is left to the caller.
 */
export function buildProposal(draft: EntryDraft, choices: Choices, today: string, only?: ReadonlySet<Group>): EntryResult {
  const checks = (group: Group): boolean => only === undefined || only.has(group);
  const fail = (field: EntryField, message: MessageKey, leg?: number): EntryResult =>
    leg === undefined ? { ok: false, field, message } : { ok: false, field, message, leg };
  const { type } = draft;

  if (checks("date") && !validDate(draft.date)) {
    return fail("date", "entry.error.date");
  }
  if (checks("date") && draft.date > today) {
    return fail("date", "entry.error.dateFuture");
  }
  const account = accountsFor(type, choices).find((a) => a.id === draft.accountId);
  if (account === undefined) {
    return fail("account", "entry.error.account");
  }
  if ((checks("date") || checks("account")) && draft.date < account.balanceStartDate) {
    return fail("date", "entry.error.dateBeforeStart");
  }
  const amount = checks("money") ? entryAmount(draft.amount, account.currency) : 0;
  if (amount === null) {
    return fail("amount", "entry.error.amount");
  }

  let categoryId: string | null = null;
  const legs: Leg[] = [];
  let toAccountId: string | null = null;
  let toAmount: number | null = null;
  let toCurrency: string | null = null;
  if (!checks("money")) {
    // Not checked, not used: the caller takes this group from the row.
  } else if (type === "transfer") {
    const to = choices.accounts.find((a) => a.id === draft.toAccountId);
    if (to === undefined || to.id === account.id) {
      return fail("toAccount", "entry.error.toAccount");
    }
    if (draft.date < to.balanceStartDate) {
      return fail("date", "entry.error.dateBeforeStart");
    }
    toAccountId = to.id;
    toCurrency = to.currency;
    if (to.currency === account.currency) {
      toAmount = amount;
    } else {
      toAmount = entryAmount(draft.toAmount, to.currency);
      if (toAmount === null) {
        return fail("toAmount", "entry.error.toAmount");
      }
    }
  } else {
    const offered = categoriesFor(type, choices);
    if (type === "refund" && draft.split.length > 0) {
      return fail("split", "entry.error.splitRefund");
    }
    if (draft.split.length === 0) {
      if (!offered.some((c) => c.id === draft.categoryId)) {
        return fail("category", "entry.error.category");
      }
      categoryId = draft.categoryId;
    } else {
      if (draft.split.length < minLegs || draft.split.length > maxLegs) {
        return fail("split", "entry.error.splitCount");
      }
      const seen = new Set<string>();
      let sum = 0;
      for (const [i, leg] of draft.split.entries()) {
        if (!offered.some((c) => c.id === leg.categoryId) || seen.has(leg.categoryId)) {
          return fail("split", "entry.error.splitCategory", i);
        }
        seen.add(leg.categoryId);
        const legAmount = entryAmount(leg.amount, account.currency);
        if (legAmount === null) {
          return fail("split", "entry.error.splitAmount", i);
        }
        const note = cleanText(leg.note, maxNote);
        if (note === false) {
          return fail("split", "entry.error.note", i);
        }
        sum += legAmount;
        legs.push({ amount_minor: legAmount, category_id: leg.categoryId, note });
      }
      if (sum !== amount) {
        return fail("split", "entry.error.splitSum");
      }
    }
  }

  let payeeId: string | null = null;
  let payeeName: string | null = null;
  if (type !== "transfer" && checks("money")) {
    if (draft.payee.kind === "existing") {
      payeeId = choices.payeeTargets.get(draft.payee.id) ?? null;
      if (payeeId === null) {
        return fail("payee", "entry.error.payee");
      }
    } else if (draft.payee.kind === "new") {
      const name = cleanText(draft.payee.name, maxPayeeName);
      if (name === false) {
        return fail("payee", "entry.error.payeeName");
      }
      payeeName = name;
    }
  }

  const note = checks("note") ? cleanText(draft.note, maxNote) : null;
  if (note === false) {
    return fail("note", "entry.error.note");
  }
  const activeTags = new Set(choices.tags.map((tag) => tag.id));
  if (checks("tags") && (draft.tagIds.length > maxTags || new Set(draft.tagIds).size !== draft.tagIds.length || !draft.tagIds.every((id) => activeTags.has(id)))) {
    return fail("tags", "entry.error.tags");
  }

  const proposal: Proposal = {
    kind: proposalKind,
    v: proposalVersion,
    transaction: {
      account_id: account.id,
      amount_minor: amount,
      category_id: categoryId,
      currency: account.currency,
      note,
      payee_id: payeeId,
      payee_name: payeeName,
      split_legs: legs,
      tag_ids: [...draft.tagIds],
      to_account_id: toAccountId,
      to_amount_minor: toAmount,
      to_currency: toCurrency,
      transaction_date: draft.date,
      type,
    },
  };
  if (only !== undefined) {
    return { ok: true, proposal };
  }
  try {
    // The structural rules once more, through the decoder every reader shares.
    decodeProposal(encodeProposal(proposal));
  } catch {
    return fail("type", "entry.error.invalid");
  }

  return { ok: true, proposal };
}

/** The draft of a proposal, for "Edit" and "Edit and send again": amounts as the phone writes them. */
export function prefill(proposal: Proposal, choices: Choices): EntryDraft {
  const t = proposal.transaction;
  const amountText = (minor: number, currency: string): string => {
    try {
      return decimalString(minor, minorUnitExponent(currency));
    } catch {
      return "";
    }
  };
  const payee: PayeeDraft =
    t.payee_id !== null
      ? { kind: "existing", id: choices.payeeTargets.get(t.payee_id) ?? t.payee_id }
      : t.payee_name !== null
        ? { kind: "new", name: t.payee_name }
        : { kind: "none" };

  return {
    type: t.type,
    date: t.transaction_date,
    accountId: t.account_id,
    payee,
    categoryId: t.category_id,
    split: t.split_legs.map((leg) => ({ categoryId: leg.category_id, amount: amountText(leg.amount_minor, t.currency), note: leg.note ?? "" })),
    amount: amountText(t.amount_minor, t.currency),
    toAccountId: t.to_account_id,
    toAmount: t.to_amount_minor === null || t.to_currency === null ? "" : amountText(t.to_amount_minor, t.to_currency),
    note: t.note ?? "",
    tagIds: [...t.tag_ids],
  };
}

/** An empty draft: today, the default account, no payee. */
export function emptyDraft(type: TransactionType, choices: Choices, today: string): EntryDraft {
  return {
    type,
    date: today,
    accountId: accountsFor(type, choices)[0]?.id ?? "",
    payee: { kind: "none" },
    categoryId: null,
    split: [],
    amount: "",
    toAccountId: null,
    toAmount: "",
    note: "",
    tagIds: [],
  };
}

/** The browser's local date as YYYY-MM-DD. */
export function localToday(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");

  return `${String(now.getFullYear()).padStart(4, "0")}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
