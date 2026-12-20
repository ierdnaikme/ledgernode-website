// SQL for the Transactions view, built from closed lists of fields, operators, sort keys and types.
// A filter's values only ever travel as bound parameters: the SQL text is assembled from constants
// in this file and from `?` placeholders (one per value, so the count of placeholders depends on
// how many values a chip holds, never on what they say). A LIKE pattern has `\`, `%` and `_` escaped
// and an ESCAPE clause, so those characters in the user's text are literal.
import { ledgerFold } from "../db/fold";
import type { SqlValue } from "../db/protocol";
import { boolFromInt, columnIndexes, type Int, intColumn, optionalText, textColumn } from "../reports/columns";
import type { ReportClient } from "../reports/run";
import { threeMinorUnitCurrencies, zeroMinorUnitCurrencies } from "../i18n/format";
import { amountScale, type Filter, isComplete, isOperatorOf, parseAmount, type SortChoice } from "./filters";

export interface TransactionsQuery {
  readonly filters: readonly Filter[];
  readonly search: string;
  readonly sort: SortChoice;
  readonly limit: number;
}

export interface BuiltQuery {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

/** The amount as a signed count of minor units in the row's own currency: money out is negative. */
const signedMinor = `CASE t.type WHEN 'expense' THEN -t.amount_minor WHEN 'transfer' THEN -t.amount_minor ELSE t.amount_minor END`;

function quoted(codes: ReadonlySet<string>): string {
  return [...codes].map((code) => `'${code}'`).join(", ");
}

/** Minor units per whole unit of the row's currency (the exponent rules of formatMoney). */
const unitsPerWhole = `CASE WHEN t.currency IN (${quoted(zeroMinorUnitCurrencies)}) THEN 1 WHEN t.currency IN (${quoted(threeMinorUnitCurrencies)}) THEN 1000 WHEN t.currency = 'CLF' THEN 10000 ELSE 100 END`;

/** A row's amount in ten-thousandths of a whole unit, so one number compares across currencies. */
const scaledAbs = `(abs(t.amount_minor) * (${String(amountScale)} / (${unitsPerWhole})))`;
const scaledSigned = `((${signedMinor}) * (${String(amountScale)} / (${unitsPerWhole})))`;

/** Types that count towards the footer's income minus spending. */
const summedTypes = `('income', 'expense', 'refund')`;

const from = `FROM transactions t
JOIN user_accounts a ON a.id = t.account_id
LEFT JOIN user_accounts ta ON ta.id = t.to_account_id
LEFT JOIN categories c ON c.id = t.category_id
LEFT JOIN payees p ON p.id = t.payee_id
LEFT JOIN transaction_reporting_dates trd ON trd.transaction_id = t.id`;

const hasLegs = `EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)`;

/** Escapes LIKE's wildcards (and the escape character) in text, for `LIKE ? ESCAPE '\'`. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

const like = `LIKE ? ESCAPE '\\'`;

/**
 * A "contains" pattern over text folded as the phone folds it (db/fold.ts): the column side is
 * ledger_fold(column), and this is the folded, escaped text between two wildcards.
 */
function foldedPattern(text: string): string {
  return likePattern(ledgerFold(text.trim()));
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

interface Condition {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

const matchesCategories = (ids: readonly string[]): Condition => ({
  sql: `((t.category_id IS NOT NULL AND t.category_id IN (${placeholders(ids.length)})) OR EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id AND l.category_id IN (${placeholders(ids.length)})))`,
  params: [...ids, ...ids],
});

const uncategorised: Condition = {
  // A system-role category, on the row or on any leg; or no category on a row that should have one.
  sql: `(t.category_id IN (SELECT id FROM categories WHERE system_role IS NOT NULL)
    OR EXISTS (SELECT 1 FROM transaction_split_legs l JOIN categories lc ON lc.id = l.category_id WHERE l.transaction_id = t.id AND lc.system_role IS NOT NULL)
    OR (t.category_id IS NULL AND t.type IN ${summedTypes} AND NOT ${hasLegs}))`,
  params: [],
};

// Every condition below is true or false, never NULL, so NOT keeps the rows it should.
const negate = (condition: Condition): Condition => ({ sql: `NOT ${condition.sql}`, params: condition.params });

/** A transfer belongs to both of its accounts. */
const matchesAccounts = (ids: readonly string[]): Condition => ({
  sql: `(t.account_id IN (${placeholders(ids.length)}) OR (t.to_account_id IS NOT NULL AND t.to_account_id IN (${placeholders(ids.length)})))`,
  params: [...ids, ...ids],
});

const hasTags = (ids: readonly string[]): Condition => ({
  sql: `EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.transaction_id = t.id AND tt.tag_id IN (${placeholders(ids.length)}))`,
  params: ids,
});

function amountValues(filter: Filter): number[] {
  const numbers = filter.values.map((value) => parseAmount(value));
  if (numbers.some((n) => n === null)) {
    throw new Error("invalid amount");
  }

  return numbers as number[];
}

function condition(filter: Filter): Condition {
  if (!isOperatorOf(filter.field, filter.op) || !isComplete(filter)) {
    throw new Error(`invalid filter: ${filter.field} ${filter.op}`);
  }
  const { values } = filter;
  const first = values[0] ?? "";
  switch (`${filter.field}.${filter.op}`) {
    case "date.is":
      return { sql: `t.transaction_date = ?`, params: [first] };
    case "date.before":
      return { sql: `t.transaction_date < ?`, params: [first] };
    case "date.after":
      return { sql: `t.transaction_date > ?`, params: [first] };
    case "date.between": {
      const [low, high] = [...values].sort();

      return { sql: `t.transaction_date BETWEEN ? AND ?`, params: [low ?? "", high ?? ""] };
    }
    case "account.oneOf":
      return matchesAccounts(values);
    case "account.notOneOf":
      return negate(matchesAccounts(values));
    case "category.oneOf":
      return matchesCategories(values);
    case "category.notOneOf":
      return negate(matchesCategories(values));
    case "category.uncategorized":
      return uncategorised;
    case "payee.oneOf":
      return { sql: `t.payee_id IN (${placeholders(values.length)})`, params: values };
    case "payee.contains":
      return { sql: `ledger_fold(p.name) ${like}`, params: [foldedPattern(first)] };
    case "amount.equals":
      return { sql: `${scaledAbs} = ?`, params: amountValues(filter) };
    case "amount.moreThan":
      return { sql: `${scaledAbs} > ?`, params: amountValues(filter) };
    case "amount.lessThan":
      return { sql: `${scaledAbs} < ?`, params: amountValues(filter) };
    case "amount.between": {
      const [low, high] = amountValues(filter).sort((a, b) => a - b);

      return { sql: `${scaledAbs} BETWEEN ? AND ?`, params: [low ?? 0, high ?? 0] };
    }
    case "note.contains":
      return { sql: `ledger_fold(t.note) ${like}`, params: [foldedPattern(first)] };
    case "note.doesNotContain":
      return { sql: `(t.note IS NULL OR ledger_fold(t.note) NOT ${like})`, params: [foldedPattern(first)] };
    case "tag.hasAny":
      return hasTags(values);
    case "tag.hasNone":
      return negate(hasTags(values));
    case "type.oneOf":
      return { sql: `t.type IN (${placeholders(values.length)})`, params: values };
    case "currency.is":
      return { sql: `t.currency = ?`, params: [first] };
    default:
      throw new Error(`invalid filter: ${filter.field} ${filter.op}`);
  }
}

/** The quick search: payee, note or category name (the row's, or any split leg's) contains the text. */
function searchCondition(search: string): Condition | null {
  const text = search.trim();
  if (text === "") {
    return null;
  }
  const pattern = foldedPattern(text);

  return {
    sql: `(ledger_fold(p.name) ${like} OR ledger_fold(t.note) ${like} OR ledger_fold(c.name) ${like}
    OR EXISTS (SELECT 1 FROM transaction_split_legs l JOIN categories lc ON lc.id = l.category_id WHERE l.transaction_id = t.id AND ledger_fold(lc.name) ${like}))`,
    params: [pattern, pattern, pattern, pattern],
  };
}

function where(query: TransactionsQuery): Condition {
  const conditions = query.filters.map(condition);
  const search = searchCondition(query.search);
  if (search !== null) {
    conditions.push(search);
  }
  if (conditions.length === 0) {
    return { sql: "", params: [] };
  }

  return { sql: `WHERE ${conditions.map((c) => c.sql).join("\n  AND ")}`, params: conditions.flatMap((c) => c.params) };
}

const direction = { ascending: "ASC", descending: "DESC" } as const;

function orderBy(sort: SortChoice): string {
  const dir = direction[sort.direction];
  switch (sort.key) {
    case "date":
      return `t.transaction_date ${dir}, t.created_at ${dir}, t.id ${dir}`;
    case "amount":
      return `${scaledSigned} ${dir}, t.transaction_date DESC, t.id`;
    case "payee":
      // Rows without a payee come last in both directions.
      return `p.name IS NULL, p.name COLLATE NOCASE ${dir}, t.transaction_date DESC, t.id`;
  }
}

export const listColumns = [
  "id",
  "type",
  "transaction_date",
  "reporting_date",
  "signed_minor",
  "currency",
  "account_name",
  "to_account_name",
  "category_name",
  "is_split",
  "payee_name",
  "note",
  "tags",
] as const;

/** Separates tag names inside one result column; a tag name is 1 to 60 characters and has no control characters. */
export const tagSeparator = "\u001f";

/** The page of rows: at most `limit`, in the chosen order. */
export function buildListQuery(query: TransactionsQuery): BuiltQuery {
  const { sql: whereSql, params } = where(query);
  const limit = Math.max(0, Math.floor(query.limit));

  return {
    sql: `SELECT t.id AS id, t.type AS type, t.transaction_date AS transaction_date, trd.reporting_date AS reporting_date, ${signedMinor} AS signed_minor,
  t.currency AS currency, a.name AS account_name, ta.name AS to_account_name, c.name AS category_name,
  ${hasLegs} AS is_split, p.name AS payee_name, t.note AS note,
  (SELECT group_concat(name, char(31)) FROM (SELECT g.name AS name FROM transaction_tags tt JOIN tags g ON g.id = tt.tag_id WHERE tt.transaction_id = t.id ORDER BY g.name COLLATE NOCASE, g.name)) AS tags
${from}
${whereSql}
ORDER BY ${orderBy(query.sort)}
LIMIT ${String(limit)}`,
    params,
  };
}

export const totalsColumns = ["currency", "row_count", "transfer_count", "other_count", "net_minor", "in_minor", "out_minor"] as const;

/** Per currency: the matching rows, the transfers among them, the rows not summed, and income minus spending. */
export function buildTotalsQuery(query: TransactionsQuery): BuiltQuery {
  const { sql: whereSql, params } = where(query);

  return {
    sql: `SELECT t.currency AS currency, COUNT(*) AS row_count,
  SUM(CASE WHEN t.type = 'transfer' THEN 1 ELSE 0 END) AS transfer_count,
  SUM(CASE WHEN t.type IN ${summedTypes} THEN 0 ELSE 1 END) AS other_count,
  SUM(CASE WHEN t.type IN ${summedTypes} THEN ${signedMinor} ELSE 0 END) AS net_minor,
  SUM(CASE WHEN t.type IN ('income', 'refund') THEN t.amount_minor ELSE 0 END) AS in_minor,
  SUM(CASE WHEN t.type = 'expense' THEN t.amount_minor ELSE 0 END) AS out_minor
${from}
${whereSql}
GROUP BY t.currency
ORDER BY t.currency`,
    params,
  };
}

// ---- The choices the builder offers ----

export const optionQueries = {
  accounts: `SELECT id, name FROM user_accounts ORDER BY is_archived, name COLLATE NOCASE, id`,
  categories: `SELECT id, name FROM categories ORDER BY is_archived, name COLLATE NOCASE, id`,
  payees: `SELECT p.id, p.name FROM payees p WHERE p.id IN (SELECT payee_id FROM transactions WHERE payee_id IS NOT NULL) ORDER BY p.name COLLATE NOCASE, p.id`,
  tags: `SELECT id, name FROM tags ORDER BY is_archived, name COLLATE NOCASE, id`,
  currencies: `SELECT DISTINCT currency AS id, currency AS name FROM transactions ORDER BY currency`,
} as const;

// ---- Running it ----

export interface TransactionRow {
  readonly id: string;
  readonly type: string;
  readonly date: string;
  readonly reportingDate: string | null;
  /** Signed minor units of `currency`: money out is negative. */
  readonly signedMinor: Int;
  readonly currency: string;
  readonly accountName: string;
  /** A transfer's other account. */
  readonly toAccountName: string | null;
  readonly categoryName: string | null;
  readonly isSplit: boolean;
  readonly payeeName: string | null;
  readonly note: string | null;
  readonly tags: readonly string[];
}

export interface CurrencyTotal {
  readonly currency: string;
  readonly count: number;
  /** Income minus spending over the income, expense and refund rows, in minor units. */
  readonly netMinor: bigint;
  /** Sum of income and refund amounts, in minor units. */
  readonly inMinor: bigint;
  /** Sum of expense amounts, in minor units. */
  readonly outMinor: bigint;
}

export interface TransactionTotals {
  /** All matching rows. */
  readonly count: number;
  /** Matching transfers, which are counted but not summed. */
  readonly transfers: number;
  /** Matching balance adjustments and opening balances, also not summed. */
  readonly others: number;
  readonly byCurrency: readonly CurrencyTotal[];
}

export interface TransactionsPage {
  readonly rows: readonly TransactionRow[];
  readonly totals: TransactionTotals;
}

export async function loadTransactions(client: ReportClient, query: TransactionsQuery): Promise<TransactionsPage> {
  const list = buildListQuery(query);
  const totals = buildTotalsQuery(query);
  const [listResult, totalsResult] = await Promise.all([client.query(list.sql, list.params), client.query(totals.sql, totals.params)]);

  const at = columnIndexes(listResult.columns, listColumns);
  const rows = listResult.rows.map((row): TransactionRow => {
    const tags = optionalText(row, at.tags, "tags");

    return {
      id: textColumn(row, at.id, "id"),
      type: textColumn(row, at.type, "type"),
      date: textColumn(row, at.transaction_date, "transaction_date"),
      reportingDate: optionalText(row, at.reporting_date, "reporting_date"),
      signedMinor: intColumn(row, at.signed_minor, "signed_minor"),
      currency: textColumn(row, at.currency, "currency"),
      accountName: textColumn(row, at.account_name, "account_name"),
      toAccountName: optionalText(row, at.to_account_name, "to_account_name"),
      categoryName: optionalText(row, at.category_name, "category_name"),
      isSplit: boolFromInt(row, at.is_split, "is_split"),
      payeeName: optionalText(row, at.payee_name, "payee_name"),
      note: optionalText(row, at.note, "note"),
      tags: tags === null ? [] : tags.split(tagSeparator),
    };
  });

  const to = columnIndexes(totalsResult.columns, totalsColumns);
  let count = 0;
  let transfers = 0;
  let others = 0;
  const byCurrency = totalsResult.rows.map((row): CurrencyTotal => {
    const rowCount = Number(intColumn(row, to.row_count, "row_count"));
    count += rowCount;
    transfers += Number(intColumn(row, to.transfer_count, "transfer_count"));
    others += Number(intColumn(row, to.other_count, "other_count"));

    return {
      currency: textColumn(row, to.currency, "currency"),
      count: rowCount,
      netMinor: BigInt(intColumn(row, to.net_minor, "net_minor")),
      inMinor: BigInt(intColumn(row, to.in_minor, "in_minor")),
      outMinor: BigInt(intColumn(row, to.out_minor, "out_minor")),
    };
  });

  return { rows, totals: { count, transfers, others: others - transfers, byCurrency } };
}

export interface Option {
  readonly id: string;
  readonly name: string;
}

export interface Options {
  readonly accounts: readonly Option[];
  readonly categories: readonly Option[];
  readonly payees: readonly Option[];
  readonly tags: readonly Option[];
  readonly currencies: readonly Option[];
}

export async function loadOptions(client: ReportClient): Promise<Options> {
  const read = async (sql: string): Promise<Option[]> => {
    const { columns, rows } = await client.query(sql, []);
    const at = columnIndexes(columns, ["id", "name"]);

    return rows.map((row) => ({ id: textColumn(row, at.id, "id"), name: textColumn(row, at.name, "name") }));
  };
  const [accounts, categories, payees, tags, currencies] = await Promise.all([
    read(optionQueries.accounts),
    read(optionQueries.categories),
    read(optionQueries.payees),
    read(optionQueries.tags),
    read(optionQueries.currencies),
  ]);

  return { accounts, categories, payees, tags, currencies };
}

/** Transaction ids among `ids` that currently have an active review reason (empty on older schemas). */
export async function loadActiveReviewIds(client: ReportClient, ids: readonly string[]): Promise<ReadonlySet<string>> {
  if (ids.length === 0) {
    return new Set();
  }
  const hasTable = await client.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transaction_review_reasons'`, []);
  if (hasTable.rows.length === 0) {
    return new Set();
  }
  const result = await client.query(
    `SELECT DISTINCT transaction_id FROM transaction_review_reasons WHERE status = 'active' AND transaction_id IN (${placeholders(ids.length)})`,
    ids,
  );
  const at = columnIndexes(result.columns, ["transaction_id"]);

  return new Set(result.rows.map((row) => textColumn(row, at.transaction_id, "transaction_id")));
}
