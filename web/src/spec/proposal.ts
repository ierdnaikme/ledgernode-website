// The proposal content of an inbox item (inbox.md part 2): the builder that writes the canonical
// bytes, and the strict decoder with the structural reasons of section 2.4 in their order. It has
// no ledger checks (part 4 belongs to the phone). No window, no document.

import { type Bytes, utf8 } from "../crypto/bytes";
import { SpecError, type SpecCode } from "./errors";
import { JsonSyntaxError, type JsonObject, type JsonValue, decodeUtf8, hasExactly, isObject, parseJson } from "./json";

export const proposalKind = "transaction.create";
export const proposalVersion = 1;
export const minLegs = 2;
export const maxLegs = 20;
export const maxTags = 20;
/** In Unicode scalar values. */
export const maxPayeeName = 200;
export const maxNote = 400;
const maxRowKeyBytes = 128;

export type TransactionType = "expense" | "income" | "transfer" | "refund";

export interface Leg {
  amount_minor: number;
  category_id: string;
  note: string | null;
}

export interface Transaction {
  account_id: string;
  amount_minor: number;
  category_id: string | null;
  currency: string;
  note: string | null;
  payee_id: string | null;
  payee_name: string | null;
  split_legs: Leg[];
  tag_ids: string[];
  to_account_id: string | null;
  to_amount_minor: number | null;
  to_currency: string | null;
  transaction_date: string;
  type: TransactionType;
}

export interface Proposal {
  kind: string;
  transaction: Transaction;
  v: number;
}

/** The structural reasons of section 2.4. The error code is "proposal." plus the reason. */
export type ProposalReason =
  | "malformed"
  | "unsupported"
  | "amount_invalid"
  | "split_invalid"
  | "transfer_invalid"
  | "text_invalid"
  | "date_invalid"
  // Phase 3 (inbox.md part 6.5): an update's own rule, third in the order
  | "change_invalid";

export function reject(reason: ProposalReason, detail: string): SpecError {
  return new SpecError(`proposal.${reason}` as SpecCode, detail);
}

/** The structural reason of an error, or undefined when it is not a proposal error. */
export function proposalReason(error: unknown): ProposalReason | undefined {
  return error instanceof SpecError && error.code.startsWith("proposal.") ? (error.code.slice(9) as ProposalReason) : undefined;
}

// ---- The builder ----

const str = (value: string): string => JSON.stringify(value);
const optional = (value: string | null): string => (value === null ? "null" : str(value));

/**
 * The canonical text of a proposal: members in ASCII order, no whitespace, minimal integers, and
 * the escapes JSON requires (JSON.stringify). It does not validate: decodeProposal does.
 */
export function proposalText(p: Proposal): string {
  const t = p.transaction;
  const legs = t.split_legs
    .map((leg) => `{"amount_minor":${leg.amount_minor},"category_id":${str(leg.category_id)},"note":${optional(leg.note)}}`)
    .join(",");
  const tags = t.tag_ids.map(str).join(",");
  const transaction =
    `{"account_id":${str(t.account_id)},"amount_minor":${t.amount_minor},"category_id":${optional(t.category_id)},` +
    `"currency":${str(t.currency)},"note":${optional(t.note)},"payee_id":${optional(t.payee_id)},` +
    `"payee_name":${optional(t.payee_name)},"split_legs":[${legs}],"tag_ids":[${tags}],` +
    `"to_account_id":${optional(t.to_account_id)},"to_amount_minor":${t.to_amount_minor === null ? "null" : t.to_amount_minor},` +
    `"to_currency":${optional(t.to_currency)},"transaction_date":${str(t.transaction_date)},"type":${str(t.type)}}`;

  return `{"kind":${str(p.kind)},"transaction":${transaction},"v":${p.v}}`;
}

/** The UTF-8 bytes of the canonical text: the plaintext of an item. */
export function encodeProposal(p: Proposal): Bytes {
  return utf8(proposalText(p));
}

// ---- The decoder ----

export const kindFormat = /^[a-z0-9.]{1,64}$/;
const currencyFormat = /^[A-Z]{3}$/;
const dateFormat = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const rowKeyFormat = new RegExp(`^[\\x20-\\x7e]{1,${maxRowKeyBytes}}$`);
const whiteSpace = /^\p{White_Space}$/u;
export const proposalTypes = new Set(["expense", "income", "transfer", "refund"]);
export const transactionMembers = [
  "account_id",
  "amount_minor",
  "category_id",
  "currency",
  "note",
  "payee_id",
  "payee_name",
  "split_legs",
  "tag_ids",
  "to_account_id",
  "to_amount_minor",
  "to_currency",
  "transaction_date",
  "type",
] as const;
const legMembers = ["amount_minor", "category_id", "note"] as const;

/** True when s holds a UTF-16 surrogate that is not half of a pair. */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }

  return false;
}

/** JSON.parse keeps a lone surrogate escape; Go turns it into U+FFFD; the spec calls it malformed. */
export function anyLoneSurrogate(value: JsonValue): boolean {
  if (typeof value === "string") {
    return hasLoneSurrogate(value);
  }
  if (Array.isArray(value)) {
    return value.some(anyLoneSurrogate);
  }
  if (isObject(value)) {
    return Object.entries(value).some(([name, member]) => hasLoneSurrogate(name) || anyLoneSurrogate(member));
  }

  return false;
}

export const malformed = (detail: string): SpecError => reject("malformed", detail);

export function rowKey(value: JsonValue | undefined, where: string): string {
  if (typeof value !== "string" || !rowKeyFormat.test(value)) {
    throw malformed(where);
  }

  return value;
}

export function nullable<T>(value: JsonValue | undefined, where: string, read: (v: JsonValue | undefined, w: string) => T): T | null {
  return value === null ? null : read(value, where);
}

export function text(value: JsonValue | undefined, where: string): string {
  if (typeof value !== "string") {
    throw malformed(where);
  }

  return value;
}

export function integer(value: JsonValue | undefined, where: string): number {
  if (typeof value !== "number") {
    throw malformed(where);
  }

  return value;
}

export function currency(value: JsonValue | undefined, where: string): string {
  if (typeof value !== "string" || !currencyFormat.test(value)) {
    throw malformed(where);
  }

  return value;
}

export function readLegs(value: JsonValue | undefined): Leg[] {
  if (!Array.isArray(value)) {
    throw malformed("split_legs is not an array");
  }

  return value.map((entry, i): Leg => {
    if (!isObject(entry) || !hasExactly(entry, legMembers)) {
      throw malformed(`split_legs[${i}]: wrong member set`);
    }

    return {
      amount_minor: integer(entry.amount_minor, `split_legs[${i}].amount_minor`),
      category_id: rowKey(entry.category_id, `split_legs[${i}].category_id`),
      note: nullable(entry.note, `split_legs[${i}].note`, text),
    };
  });
}

export function readTags(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value) || value.length > maxTags) {
    throw malformed("tag_ids");
  }
  const seen = new Set<string>();

  return value.map((entry, i) => {
    const key = rowKey(entry, `tag_ids[${i}]`);
    if (seen.has(key)) {
      throw malformed(`tag_ids[${i}]: duplicate`);
    }
    seen.add(key);

    return key;
  });
}

/** Reason 1 for the transaction object: the member set, the JSON types and the formats. */
function readTransaction(object: JsonObject): Transaction {
  if (!hasExactly(object, transactionMembers)) {
    throw malformed("transaction: wrong member set");
  }
  const type = object.type;
  if (typeof type !== "string" || !proposalTypes.has(type)) {
    throw malformed("type");
  }
  const transaction: Transaction = {
    account_id: rowKey(object.account_id, "account_id"),
    amount_minor: integer(object.amount_minor, "amount_minor"),
    category_id: nullable(object.category_id, "category_id", rowKey),
    currency: currency(object.currency, "currency"),
    note: nullable(object.note, "note", text),
    payee_id: nullable(object.payee_id, "payee_id", rowKey),
    payee_name: nullable(object.payee_name, "payee_name", text),
    split_legs: readLegs(object.split_legs),
    tag_ids: readTags(object.tag_ids),
    to_account_id: nullable(object.to_account_id, "to_account_id", rowKey),
    to_amount_minor: nullable(object.to_amount_minor, "to_amount_minor", integer),
    to_currency: nullable(object.to_currency, "to_currency", currency),
    transaction_date: text(object.transaction_date, "transaction_date"),
    type: type as TransactionType,
  };
  if (transaction.payee_id !== null && transaction.payee_name !== null) {
    throw malformed("both payee_id and payee_name");
  }

  return transaction;
}

export function checkAmounts(t: Transaction): void {
  if (t.amount_minor < 1 || (t.to_amount_minor !== null && t.to_amount_minor < 1)) {
    throw reject("amount_invalid", "amount below 1");
  }
  t.split_legs.forEach((leg, i) => {
    if (leg.amount_minor < 1) {
      throw reject("amount_invalid", `split_legs[${i}].amount_minor below 1`);
    }
  });
}

export function checkSplit(t: Transaction): void {
  const hasCategory = t.category_id !== null;
  const hasLegs = t.split_legs.length > 0;
  if (t.type === "transfer") {
    return; // a transfer's category and legs are transfer_invalid
  }
  if (t.type === "refund") {
    if (!hasCategory || hasLegs) {
      throw reject("split_invalid", "a refund wants a category and no legs");
    }
  } else if (hasCategory === hasLegs) {
    throw reject("split_invalid", "want exactly one of category_id and split_legs");
  }
  if (!hasLegs) {
    return;
  }
  if (t.split_legs.length < minLegs || t.split_legs.length > maxLegs) {
    throw reject("split_invalid", `${t.split_legs.length} legs, want ${minLegs} to ${maxLegs}`);
  }
  const seen = new Set<string>();
  let sum = 0n; // up to 20 safe integers can leave the exact range of a double
  for (const leg of t.split_legs) {
    if (seen.has(leg.category_id)) {
      throw reject("split_invalid", "repeated leg category");
    }
    seen.add(leg.category_id);
    sum += BigInt(leg.amount_minor);
  }
  if (sum !== BigInt(t.amount_minor)) {
    throw reject("split_invalid", "legs do not sum to amount_minor");
  }
}

export function checkTransfer(t: Transaction): void {
  const hasTo = t.to_account_id !== null || t.to_amount_minor !== null || t.to_currency !== null;
  if (t.type !== "transfer") {
    if (hasTo) {
      throw reject("transfer_invalid", `to_* members on a ${t.type}`);
    }

    return;
  }
  if (t.to_account_id === null || t.to_amount_minor === null || t.to_currency === null) {
    throw reject("transfer_invalid", "a transfer wants to_account_id, to_amount_minor and to_currency");
  }
  if (t.to_account_id === t.account_id) {
    throw reject("transfer_invalid", "to_account_id equals account_id");
  }
  if (t.category_id !== null || t.split_legs.length > 0 || t.payee_id !== null || t.payee_name !== null) {
    throw reject("transfer_invalid", "a transfer has no category, legs or payee");
  }
  if (t.to_currency === t.currency && t.to_amount_minor !== t.amount_minor) {
    throw reject("transfer_invalid", "same-currency transfer with two amounts");
  }
}

/**
 * The cross-language text rules of section 2.3: NFC, no C0, DEL or C1 control, no bidi embedding,
 * override or isolate, not blank, and at most limit Unicode scalar values.
 */
export function validText(s: string, limit: number): boolean {
  const scalars = Array.from(s);
  if (scalars.length > limit || s.normalize("NFC") !== s) {
    return false;
  }
  let blank = true;
  for (const ch of scalars) {
    const c = ch.codePointAt(0)!;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) {
      return false;
    }
    if (!whiteSpace.test(ch)) {
      blank = false;
    }
  }

  return !blank;
}

export function checkText(t: Transaction): void {
  if (t.payee_name !== null && !validText(t.payee_name, maxPayeeName)) {
    throw reject("text_invalid", "payee_name");
  }
  if (t.note !== null && !validText(t.note, maxNote)) {
    throw reject("text_invalid", "note");
  }
  t.split_legs.forEach((leg, i) => {
    if (leg.note !== null && !validText(leg.note, maxNote)) {
      throw reject("text_invalid", `split_legs[${i}].note`);
    }
  });
}

function leap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** YYYY-MM-DD, a valid Gregorian date, with a year from 0001 to 9999. */
export function checkDate(s: string): void {
  if (dateFormat.test(s)) {
    const year = Number(s.slice(0, 4));
    const month = Number(s.slice(5, 7));
    const day = Number(s.slice(8, 10));
    const days = [31, leap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days!) {
      return;
    }
  }
  throw reject("date_invalid", "transaction_date");
}

/**
 * Step 7 of the item validation order: decodes the plaintext of an item, starting from its bytes
 * (strict UTF-8, a byte order mark refused), and applies the structural reasons in the order of
 * section 2.4. The first failure wins and is a SpecError whose code is "proposal." plus the
 * reason. A well-formed kind and version this build does not take is proposal.unsupported.
 */
export function decodeProposal(bytes: Bytes): Proposal {
  let value: JsonValue;
  try {
    value = parseJson(decodeUtf8(bytes), "reject").value;
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw malformed(`not one strict JSON object: ${error.message}`);
    }
    throw error;
  }
  if (!isObject(value) || !hasExactly(value, ["kind", "transaction", "v"])) {
    throw malformed("not an object with exactly kind, transaction and v");
  }
  if (anyLoneSurrogate(value)) {
    throw malformed("an unpaired surrogate escape");
  }
  const kind = value.kind;
  if (typeof kind !== "string" || !kindFormat.test(kind)) {
    throw malformed("kind");
  }
  const v = value.v;
  if (typeof v !== "number" || v < 1) {
    throw malformed("v");
  }
  const body = value.transaction;
  if (!isObject(body)) {
    throw malformed("transaction is not an object");
  }
  if (kind !== proposalKind || v !== proposalVersion) {
    throw reject("unsupported", `kind ${kind}, v ${v}`);
  }
  const transaction = readTransaction(body);
  checkAmounts(transaction);
  checkSplit(transaction);
  checkTransfer(transaction);
  checkText(transaction);
  checkDate(transaction.transaction_date);

  return { kind, transaction, v };
}
