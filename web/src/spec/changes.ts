// The Phase 3 proposal kinds (inbox.md part 6): the builders that write their canonical bytes and
// the strict decoder with the structural reasons of section 6.5 in their order. The decoder is for
// tests and for opening a local copy; the phone is the authority. It has no ledger checks. No
// window, no document.

import { type Bytes, utf8 } from "../crypto/bytes";
import { SpecError } from "./errors";
import { type FileProposal, decodeFile, fileKind, fileVersion } from "./file";
import { JsonSyntaxError, type JsonObject, type JsonValue, decodeUtf8, hasExactly, isObject, parseJson } from "./json";
import {
  type Leg,
  type Proposal,
  type Transaction,
  type TransactionType,
  anyLoneSurrogate,
  checkAmounts,
  checkDate,
  checkSplit,
  checkText,
  checkTransfer,
  currency,
  decodeProposal,
  integer,
  kindFormat,
  malformed,
  maxLegs,
  nullable,
  proposalTypes,
  readLegs,
  readTags,
  reject,
  rowKey,
  text,
  transactionMembers,
} from "./proposal";

export const updateKind = "transaction.update";
export const deleteKind = "transaction.delete";
export const reviewKind = "transaction.review";
export const changeVersion = 1;
export const maxDismiss = 3;
/** The reasons a review answer may dismiss (inbox.md part 6.4). */
export const dismissibleReasons = ["low_confidence_date", "missing_payee", "possible_duplicate"] as const;

export interface AccountGroup {
  account_id: string;
  currency: string;
}

export interface MoneyGroup {
  type: TransactionType;
  amount_minor: number;
  category_id: string | null;
  split_legs: Leg[];
  payee_id: string | null;
  payee_name: string | null;
  to_account_id: string | null;
  to_amount_minor: number | null;
  to_currency: string | null;
}

/** Whole groups of an update's members. An absent group is undefined. */
export interface Fields {
  date?: string;
  account?: AccountGroup;
  money?: MoneyGroup;
  note?: { note: string | null };
  tags?: string[];
}

export interface Update {
  transaction_id: string;
  base_semantic_revision: number;
  base: Fields;
  changes: Fields;
}

export interface Delete {
  transaction_id: string;
  base_semantic_revision: number;
}

export interface Review {
  transaction_id: string;
  dismiss: string[];
}

// ---- The builders ----

const str = (value: string): string => JSON.stringify(value);
const optional = (value: string | null): string => (value === null ? "null" : str(value));
const optionalInt = (value: number | null): string => (value === null ? "null" : String(value));

function legsText(legs: readonly Leg[]): string {
  return `[${legs.map((leg) => `{"amount_minor":${leg.amount_minor},"category_id":${str(leg.category_id)},"note":${optional(leg.note)}}`).join(",")}]`;
}

/** The members of Fields as `"name":value` entries, in ASCII order. */
function fieldsText(f: Fields): string {
  const members: [string, string][] = [];
  if (f.date !== undefined) {
    members.push(["transaction_date", str(f.date)]);
  }
  if (f.account !== undefined) {
    members.push(["account_id", str(f.account.account_id)], ["currency", str(f.account.currency)]);
  }
  if (f.money !== undefined) {
    const m = f.money;
    members.push(
      ["type", str(m.type)],
      ["amount_minor", String(m.amount_minor)],
      ["category_id", optional(m.category_id)],
      ["split_legs", legsText(m.split_legs)],
      ["payee_id", optional(m.payee_id)],
      ["payee_name", optional(m.payee_name)],
      ["to_account_id", optional(m.to_account_id)],
      ["to_amount_minor", optionalInt(m.to_amount_minor)],
      ["to_currency", optional(m.to_currency)],
    );
  }
  if (f.note !== undefined) {
    members.push(["note", optional(f.note.note)]);
  }
  if (f.tags !== undefined) {
    members.push(["tag_ids", `[${f.tags.map(str).join(",")}]`]);
  }
  members.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return `{${members.map(([name, value]) => `"${name}":${value}`).join(",")}}`;
}

/** The canonical text of an update: members in ASCII order, no whitespace. It does not validate. */
export function updateText(u: Update): string {
  return (
    `{"base":${fieldsText(u.base)},"base_semantic_revision":${u.base_semantic_revision},"changes":${fieldsText(u.changes)},` +
    `"kind":${str(updateKind)},"transaction_id":${str(u.transaction_id)},"v":${changeVersion}}`
  );
}

export function deleteText(d: Delete): string {
  return `{"base_semantic_revision":${d.base_semantic_revision},"kind":${str(deleteKind)},"transaction_id":${str(d.transaction_id)},"v":${changeVersion}}`;
}

export function reviewText(r: Review): string {
  return `{"dismiss":[${r.dismiss.map(str).join(",")}],"kind":${str(reviewKind)},"transaction_id":${str(r.transaction_id)},"v":${changeVersion}}`;
}

export const encodeUpdate = (u: Update): Bytes => utf8(updateText(u));
export const encodeDelete = (d: Delete): Bytes => utf8(deleteText(d));
export const encodeReview = (r: Review): Bytes => utf8(reviewText(r));

// ---- The decoder ----

/** A proposal of one of the three Phase 3 kinds, as the UI hands it to the worker. */
export type ChangeProposal =
  | { type: "update"; update: Update }
  | { type: "delete"; delete: Delete }
  | { type: "review"; review: Review };

/** The plaintext of a change proposal. It does not validate: decodeChange does. */
export function encodeChange(change: ChangeProposal): Bytes {
  switch (change.type) {
    case "update":
      return encodeUpdate(change.update);
    case "delete":
      return encodeDelete(change.delete);
    case "review":
      return encodeReview(change.review);
  }
}

/** True for a ChangeProposal, false for a Phase 2 create Proposal. */
export function isChange(proposal: object): proposal is ChangeProposal {
  return "type" in proposal && ["update", "delete", "review"].includes((proposal as { type: unknown }).type as string);
}

export type DecodedProposal =
  | { type: "create"; proposal: Proposal }
  | { type: "update"; update: Update }
  | { type: "delete"; delete: Delete }
  | { type: "review"; review: Review }
  | { type: "file"; file: FileProposal };

const unknownKinds = new Set([updateKind, deleteKind, reviewKind]);
const groups: readonly (readonly string[])[] = [
  ["transaction_date"],
  ["account_id", "currency"],
  ["type", "amount_minor", "category_id", "split_legs", "payee_id", "payee_name", "to_account_id", "to_amount_minor", "to_currency"],
  ["note"],
  ["tag_ids"],
];

const changeInvalid = (detail: string): SpecError => reject("change_invalid", detail);

function readTransactionId(object: JsonObject): string {
  return rowKey(object.transaction_id, "transaction_id");
}

function readBaseRevision(object: JsonObject): number {
  const n = object.base_semantic_revision;
  if (typeof n !== "number" || n < 0) {
    throw malformed("base_semantic_revision");
  }

  return n;
}

function decodeDelete(object: JsonObject): Delete {
  if (!hasExactly(object, ["base_semantic_revision", "kind", "transaction_id", "v"])) {
    throw malformed("wrong member set");
  }

  return { transaction_id: readTransactionId(object), base_semantic_revision: readBaseRevision(object) };
}

function decodeReview(object: JsonObject): Review {
  if (!hasExactly(object, ["dismiss", "kind", "transaction_id", "v"])) {
    throw malformed("wrong member set");
  }
  const transactionId = readTransactionId(object);
  const list = object.dismiss;
  if (!Array.isArray(list) || list.length < 1 || list.length > maxDismiss) {
    throw malformed("dismiss");
  }
  const seen = new Set<string>();
  const dismiss = list.map((entry, i) => {
    if (typeof entry !== "string" || !(dismissibleReasons as readonly string[]).includes(entry) || seen.has(entry)) {
      throw malformed(`dismiss[${i}]`);
    }
    seen.add(entry);

    return entry;
  });

  return { transaction_id: transactionId, dismiss };
}

interface Partial14 {
  has: Set<string>;
  tx: Transaction;
}

/** The members of a changes or base object: names among the fourteen, each value of part 2.2's format. */
function readPartial(value: JsonValue | undefined, isChanges: boolean): Partial14 {
  if (!isObject(value)) {
    throw malformed("changes or base is not an object");
  }
  const has = new Set<string>();
  for (const name of Object.keys(value)) {
    if (!(transactionMembers as readonly string[]).includes(name)) {
      throw malformed(`unknown member ${name}`);
    }
    has.add(name);
  }
  const tx: Transaction = {
    account_id: "", amount_minor: 0, category_id: null, currency: "", note: null, payee_id: null, payee_name: null,
    split_legs: [], tag_ids: [], to_account_id: null, to_amount_minor: null, to_currency: null, transaction_date: "", type: "expense",
  };
  if (has.has("type")) {
    const type = value.type;
    if (typeof type !== "string" || !proposalTypes.has(type)) {
      throw malformed("type");
    }
    tx.type = type as TransactionType;
  }
  if (has.has("transaction_date")) {
    tx.transaction_date = text(value.transaction_date, "transaction_date");
  }
  if (has.has("amount_minor")) {
    tx.amount_minor = integer(value.amount_minor, "amount_minor");
  }
  if (has.has("currency")) {
    tx.currency = currency(value.currency, "currency");
  }
  if (has.has("account_id")) {
    tx.account_id = rowKey(value.account_id, "account_id");
  }
  if (has.has("to_account_id")) {
    tx.to_account_id = nullable(value.to_account_id, "to_account_id", rowKey);
  }
  if (has.has("to_amount_minor")) {
    tx.to_amount_minor = nullable(value.to_amount_minor, "to_amount_minor", integer);
  }
  if (has.has("to_currency")) {
    tx.to_currency = nullable(value.to_currency, "to_currency", currency);
  }
  if (has.has("category_id")) {
    tx.category_id = nullable(value.category_id, "category_id", rowKey);
  }
  if (has.has("payee_id")) {
    tx.payee_id = nullable(value.payee_id, "payee_id", rowKey);
  }
  if (has.has("payee_name")) {
    tx.payee_name = nullable(value.payee_name, "payee_name", text);
  }
  if (has.has("note")) {
    tx.note = nullable(value.note, "note", text);
  }
  // Only changes enforces "not both": base.payee_name is change_invalid when it is not null.
  if (isChanges && tx.payee_id !== null && tx.payee_name !== null) {
    throw malformed("both payee_id and payee_name");
  }
  if (has.has("tag_ids")) {
    tx.tag_ids = readTags(value.tag_ids);
  }
  if (has.has("split_legs")) {
    tx.split_legs = readLegs(value.split_legs);
    if (!isChanges && tx.split_legs.length > maxLegs) {
      throw malformed(`base has more than ${maxLegs} legs`);
    }
  }

  return { has, tx };
}

function isWhole(has: Set<string>): boolean {
  return groups.every((group) => {
    const n = group.filter((name) => has.has(name)).length;

    return n === 0 || n === group.length;
  });
}

function fieldsOf(p: Partial14): Fields {
  const { has, tx } = p;
  const f: Fields = {};
  if (has.has("transaction_date")) {
    f.date = tx.transaction_date;
  }
  if (has.has("account_id")) {
    f.account = { account_id: tx.account_id, currency: tx.currency };
  }
  if (has.has("type")) {
    f.money = {
      type: tx.type, amount_minor: tx.amount_minor, category_id: tx.category_id, split_legs: tx.split_legs, payee_id: tx.payee_id,
      payee_name: tx.payee_name, to_account_id: tx.to_account_id, to_amount_minor: tx.to_amount_minor, to_currency: tx.to_currency,
    };
  }
  if (has.has("note")) {
    f.note = { note: tx.note };
  }
  if (has.has("tag_ids")) {
    f.tags = tx.tag_ids;
  }

  return f;
}

/** Fields with the tags sorted: tags are compared as a set. */
function withSortedTags(f: Fields): Fields {
  return f.tags === undefined ? f : { ...f, tags: [...f.tags].sort() };
}

function decodeUpdate(object: JsonObject): Update {
  if (!hasExactly(object, ["base", "base_semantic_revision", "changes", "kind", "transaction_id", "v"])) {
    throw malformed("wrong member set");
  }
  const transactionId = readTransactionId(object);
  const revision = readBaseRevision(object);
  const changes = readPartial(object.changes, true);
  const base = readPartial(object.base, false);

  // Reason 3, change_invalid.
  if (changes.has.size === 0) {
    throw changeInvalid("changes is empty");
  }
  if (!isWhole(changes.has)) {
    throw changeInvalid("changes holds part of a group");
  }
  if (changes.has.size !== base.has.size || [...changes.has].some((name) => !base.has.has(name))) {
    throw changeInvalid("base members are not those of changes");
  }
  if (base.tx.payee_name !== null) {
    throw changeInvalid("base.payee_name is not null");
  }
  const update: Update = { transaction_id: transactionId, base_semantic_revision: revision, base: fieldsOf(base), changes: fieldsOf(changes) };
  const c = update.changes;
  const b = update.base;
  if (c.money !== undefined && b.money !== undefined && c.money.type !== b.money.type && (c.money.type === "transfer" || b.money.type === "transfer")) {
    throw changeInvalid("a type change to or from transfer");
  }
  if (fieldsText(withSortedTags(c)) === fieldsText(withSortedTags(b))) {
    throw changeInvalid("changes equal base");
  }

  // Reasons 4 to 8, on changes only.
  if (c.money !== undefined) {
    const tx: Transaction = { ...changes.tx, account_id: "", currency: "" };
    if (c.account !== undefined) {
      tx.account_id = c.account.account_id;
      tx.currency = c.account.currency;
    }
    checkAmounts(tx);
    checkSplit(tx);
    checkTransfer(tx); // an empty account_id or currency never equals a to_* member
  }
  checkText({
    ...changes.tx,
    payee_name: c.money === undefined ? null : c.money.payee_name,
    split_legs: c.money === undefined ? [] : c.money.split_legs,
    note: c.note === undefined ? null : c.note.note,
  });
  if (c.date !== undefined) {
    checkDate(c.date);
  }

  return update;
}

/**
 * Step 7 of the item validation order for every kind of Phase 2 and Phase 3 (inbox.md parts 6.1 and
 * 7.1): it parses the plaintext strictly, reads kind and v first, and applies the kind's own rules
 * and the structural reasons in the order of part 6.5 (7.1 for a file). A rejection is a SpecError
 * whose code is "proposal." plus the reason. For a pair outside the five it behaves as
 * decodeProposal does.
 */
export function decodeChange(bytes: Bytes): DecodedProposal {
  let value: JsonValue;
  try {
    value = parseJson(decodeUtf8(bytes), "reject").value;
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw malformed(`not one strict JSON object: ${error.message}`);
    }
    throw error;
  }
  if (!isObject(value) || anyLoneSurrogate(value)) {
    throw malformed("not one strict JSON object");
  }
  const kind = value.kind;
  if (typeof kind !== "string" || !kindFormat.test(kind)) {
    throw malformed("kind");
  }
  const v = value.v;
  if (typeof v !== "number" || v < 1) {
    throw malformed("v");
  }
  if (kind === fileKind) {
    if (v !== fileVersion) {
      throw reject("unsupported", `kind ${kind}, v ${v}`);
    }

    return { type: "file", file: decodeFile(value) };
  }
  if (unknownKinds.has(kind)) {
    if (v !== changeVersion) {
      throw reject("unsupported", `kind ${kind}, v ${v}`);
    }
    if (kind === updateKind) {
      return { type: "update", update: decodeUpdate(value) };
    }

    return kind === deleteKind ? { type: "delete", delete: decodeDelete(value) } : { type: "review", review: decodeReview(value) };
  }

  return { type: "create", proposal: decodeProposal(bytes) };
}
