// Validation of the mirror content (mirror.md sections 1 to 3, 6 and 8): the exact top-level
// members, the table set per minor, each row's exact columns and types, and the shape of the
// anchors. It only checks shape; the CHECK, UNIQUE and foreign-key rules of the reference DDL run
// when M9's loader inserts the rows into SQLite (mirror.constraint). No window, no document.

import { SpecError } from "./errors";
import { JsonSyntaxError, type JsonObject, type JsonValue, decodeUtf8, hasExactly, isObject, parseJson } from "./json";

/** The highest mirror schema minor this reader reads. */
export const supportedMinor = 4;

export interface Column {
  name: string;
  integer: boolean;
  nullable: boolean;
}

export interface Table {
  name: string;
  /** The minor that added the table: 0 for 1.0, 1 for 1.1. */
  since: number;
  /** In DDL order. */
  columns: Column[];
}

/**
 * The frozen tables and columns of mirror.md section 4, in the order of that table, which is the
 * order a reader scans them and reports the first failure. One token per column: a bare name is
 * TEXT NOT NULL, ":int" makes it INTEGER and a trailing "?" makes it nullable. A Go test
 * (web/mirrorcolumns_test.go) compares this text with the table in mirror.md, so this is the
 * single copy TypeScript holds and the spec stays its source.
 */
const tableSources = [
  {
    name: "user_accounts",
    since: 0,
    columns: `
      id name normalized_name type currency opening_balance_minor:int opened_on balance_start_date
      is_default:int credit_balance_style is_archived:int created_at updated_at
    `,
  },
  {
    name: "categories",
    since: 0,
    columns: `
      id name normalized_name kind description? system_role? icon_name? tint_name? is_archived:int
      created_at updated_at
    `,
  },
  {
    name: "payees",
    since: 0,
    columns: `
      id name normalized_name deleted_at? merged_into_payee_id? created_at updated_at
    `,
  },
  {
    name: "transactions",
    since: 0,
    columns: `
      id type transaction_date amount_minor:int currency account_id to_account_id?
      to_amount_minor:int? to_currency? category_id? payee_id? note? target_balance_minor:int?
      linked_transaction_id? source created_at updated_at semantic_revision:int
    `,
  },
  {
    name: "transaction_split_legs",
    since: 0,
    columns: `
      id transaction_id category_id amount_minor:int note? line_order:int created_at
    `,
  },
  {
    name: "ledger_accounts",
    since: 0,
    columns: `
      id kind currency user_account_id? category_id? created_at
    `,
  },
  {
    name: "ledger_entries",
    since: 0,
    columns: `
      id transaction_id ledger_account_id side amount_minor:int line_order:int created_at
    `,
  },
  {
    name: "tags",
    since: 0,
    columns: `
      id name normalized_name is_archived:int created_at updated_at
    `,
  },
  {
    name: "transaction_tags",
    since: 0,
    columns: `
      transaction_id tag_id created_at
    `,
  },
  {
    name: "receipts",
    since: 1,
    columns: `
      id transaction_id currency receipt_date? lines_total_minor:int paid_another_way_minor:int
      paid_another_way_coverage applied_amount_minor:int parser_version:int created_at updated_at
    `,
  },
  {
    name: "receipt_lines",
    since: 1,
    columns: `
      id receipt_id line_order:int description normalized_key gross_minor:int discount_minor:int
      net_minor:int product_type category_id
    `,
  },
  {
    name: "receipt_product_memories",
    since: 1,
    columns: `
      normalized_key display_text product_type category_override_id? confirmed_count:int updated_at
    `,
  },
  {
    name: "transaction_review_reasons",
    since: 3,
    columns: `
      transaction_id reason status created_at updated_at
    `,
  },
  {
    name: "transaction_reporting_dates",
    since: 4,
    columns: `
      transaction_id reporting_date
    `,
  },
  {
    name: "products",
    since: 5,
    columns: `
      id name common_name?
    `,
  },
  {
    name: "product_texts",
    since: 5,
    columns: `
      normalized_key product_id
    `,
  },
  {
    name: "receipt_line_quantities",
    since: 5,
    columns: `
      receipt_line_id amount:int unit
    `,
  },
] as const;

function parseColumn(token: string): Column {
  const nullable = token.endsWith("?");
  const bare = nullable ? token.slice(0, -1) : token;
  const integer = bare.endsWith(":int");

  return { name: integer ? bare.slice(0, -4) : bare, integer, nullable };
}

export const tables: readonly Table[] = tableSources.map((source) => ({
  name: source.name,
  since: source.since,
  columns: source.columns.trim().split(/\s+/).map(parseColumn),
}));

/** The tables defined up to and including the given minor, in scan order. 1.2 adds no table. */
export function tablesFor(minor: number): Table[] {
  return tables.filter((table) => table.since <= minor);
}

/** A row's values in column order: a string, a safe integer or null. */
export type Row = (string | number | null)[];

export interface AccountBalance {
  account_id: string;
  balance_minor: number;
  currency: string;
}

export interface CategoryMonth {
  category_id: string;
  currency: string;
  month: string;
  net_minor: number;
}

export interface Anchors {
  months: string[];
  account_balances: AccountBalance[];
  category_months: CategoryMonth[];
}

export interface MirrorContent {
  baseCurrency: string;
  interfaceLanguage: string;
  anchors: Anchors;
  /** The 1.2 inbox member. Null for content of minor 0 or 1, and when this reader ignores it (the envelope's minor is above the reader's). */
  inbox: Inbox | null;
  /** Only the tables this reader loads: those defined up to min(header minor, reader minor). */
  tables: Record<string, Row[]>;
}

/** The results a phone records (inbox.md part 4). conflicted is reserved: a Phase 2 phone never writes it. */
export type Outcome = "applied" | "declined" | "invalid" | "conflicted";

export interface InboxResult {
  browser_device_id: string;
  decided_at_ms: number;
  item_id: string;
  outcome: Outcome;
  /** Set exactly when outcome is invalid. */
  reason: string | null;
  /** Set only when outcome is applied. */
  transaction_id: string | null;
}

/** The 1.2 inbox member (mirror.md section 9). */
export interface Inbox {
  accepts: string[];
  outcomes: InboxResult[];
}

export const maxAccepts = 16;
export const maxOutcomes = 1000;
const acceptsPattern = /^[a-z0-9.]{1,64}$/;
const reasonPattern = /^[a-z_]{1,32}$/;
const outcomes = new Set<string>(["applied", "declined", "invalid", "conflicted"]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const currencyPattern = /^[A-Z]{3}$/;
const monthPattern = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const languages = new Set(["en", "fr", "de", "pt", "ro"]);

function malformed(detail: string): SpecError {
  return new SpecError("mirror.malformed", detail);
}

/**
 * Requires the names. With exact it also forbids any other member; without it (a header minor
 * above the reader's) extra members are ignored.
 */
function checkMembers(object: JsonObject, exact: boolean, names: readonly string[], where: string): void {
  if (exact) {
    if (!hasExactly(object, names)) {
      throw malformed(`${where}: wrong member set`);
    }

    return;
  }
  for (const name of names) {
    if (!(name in object)) {
      throw malformed(`${where}: missing ${name}`);
    }
  }
}

function readString(object: JsonObject, name: string): string | undefined {
  const member = object[name];

  return typeof member === "string" ? member : undefined;
}

function readAnchors(value: JsonValue | undefined): Anchors {
  if (!isObject(value) || !hasExactly(value, ["account_balances", "category_months", "months"])) {
    throw malformed("anchors: wrong member set");
  }
  const monthList = value.months;
  if (!Array.isArray(monthList) || monthList.length !== 4) {
    throw malformed("anchors.months: want exactly 4 months");
  }
  const months: string[] = [];
  monthList.forEach((month, i) => {
    if (typeof month !== "string" || !monthPattern.test(month) || (i > 0 && month <= months[i - 1]!)) {
      throw malformed(`anchors.months[${i}]`);
    }
    months.push(month);
  });

  const balances = value.account_balances;
  if (!Array.isArray(balances)) {
    throw malformed("anchors.account_balances is not an array");
  }
  const account_balances = balances.map((row, i): AccountBalance => {
    if (!isObject(row) || !hasExactly(row, ["account_id", "balance_minor", "currency"])) {
      throw malformed(`anchors.account_balances[${i}]: wrong member set`);
    }
    const account_id = readString(row, "account_id");
    const currency = readString(row, "currency");
    const balance_minor = row.balance_minor;
    if (!account_id || currency === undefined || !currencyPattern.test(currency) || typeof balance_minor !== "number") {
      throw malformed(`anchors.account_balances[${i}]: bad value`);
    }

    return { account_id, balance_minor, currency };
  });

  const categories = value.category_months;
  if (!Array.isArray(categories)) {
    throw malformed("anchors.category_months is not an array");
  }
  const category_months = categories.map((row, i): CategoryMonth => {
    if (!isObject(row) || !hasExactly(row, ["category_id", "currency", "month", "net_minor"])) {
      throw malformed(`anchors.category_months[${i}]: wrong member set`);
    }
    const category_id = readString(row, "category_id");
    const currency = readString(row, "currency");
    const month = readString(row, "month");
    const net_minor = row.net_minor;
    if (
      !category_id ||
      currency === undefined ||
      !currencyPattern.test(currency) ||
      month === undefined ||
      !monthPattern.test(month) ||
      typeof net_minor !== "number"
    ) {
      throw malformed(`anchors.category_months[${i}]: bad value`);
    }

    return { category_id, currency, month, net_minor };
  });

  return { months, account_balances, category_months };
}

function readOutcome(row: JsonValue | undefined, i: number): InboxResult {
  const where = `inbox.outcomes[${i}]`;
  if (
    !isObject(row) ||
    !hasExactly(row, ["browser_device_id", "decided_at_ms", "item_id", "outcome", "reason", "transaction_id"])
  ) {
    throw malformed(`${where}: wrong member set`);
  }
  const { browser_device_id, decided_at_ms, item_id, outcome, reason, transaction_id } = row;
  if (typeof browser_device_id !== "string" || !uuidPattern.test(browser_device_id)) {
    throw malformed(`${where}.browser_device_id`);
  }
  if (typeof decided_at_ms !== "number" || decided_at_ms < 0) {
    throw malformed(`${where}.decided_at_ms`);
  }
  if (typeof item_id !== "string" || !uuidPattern.test(item_id)) {
    throw malformed(`${where}.item_id`);
  }
  if (typeof outcome !== "string" || !outcomes.has(outcome)) {
    throw malformed(`${where}.outcome`);
  }
  if (reason !== null && (typeof reason !== "string" || !reasonPattern.test(reason))) {
    throw malformed(`${where}.reason`);
  }
  if ((outcome === "invalid") !== (reason !== null)) {
    throw malformed(`${where}: reason is set exactly when the outcome is invalid`);
  }
  if (transaction_id !== null && (typeof transaction_id !== "string" || transaction_id === "" || outcome !== "applied")) {
    throw malformed(`${where}.transaction_id`);
  }

  return { browser_device_id, decided_at_ms, item_id, outcome: outcome as Outcome, reason, transaction_id };
}

function readInbox(value: JsonValue | undefined): Inbox {
  if (!isObject(value) || !hasExactly(value, ["accepts", "outcomes"])) {
    throw malformed("inbox: wrong member set");
  }
  const acceptList = value.accepts;
  if (!Array.isArray(acceptList) || acceptList.length > maxAccepts) {
    throw malformed(`inbox.accepts: want at most ${maxAccepts} strings`);
  }
  const seen = new Set<string>();
  const accepts = acceptList.map((entry, i) => {
    if (typeof entry !== "string" || !acceptsPattern.test(entry) || seen.has(entry)) {
      throw malformed(`inbox.accepts[${i}]`);
    }
    seen.add(entry);

    return entry;
  });
  const rows = value.outcomes;
  if (!Array.isArray(rows) || rows.length > maxOutcomes) {
    throw malformed(`inbox.outcomes: want at most ${maxOutcomes} rows`);
  }
  const ids = new Set<string>();
  const results = rows.map((row, i) => {
    const result = readOutcome(row, i);
    if (ids.has(result.item_id)) {
      throw malformed(`inbox.outcomes[${i}]: duplicate item_id`);
    }
    ids.add(result.item_id);

    return result;
  });

  return { accepts, outcomes: results };
}

function readRows(table: Table, value: JsonValue | undefined): Row[] {
  if (!Array.isArray(value)) {
    throw malformed(`${table.name} is not an array`);
  }
  const columns = table.columns;
  const names = columns.map((c) => c.name);

  return value.map((entry, i): Row => {
    if (!isObject(entry) || !hasExactly(entry, names)) {
      throw malformed(`${table.name} row ${i}: wrong member set`);
    }
    return columns.map((column): string | number | null => {
      const member = entry[column.name];
      if (member === null && column.nullable) {
        return null;
      }
      if (typeof member === "string" && !column.integer) {
        return member;
      }
      // The parser only produces safe integers, so a number here is one.
      if (typeof member === "number" && column.integer) {
        return member;
      }
      throw malformed(`${table.name} row ${i}: ${column.name} has the wrong type`);
    });
  });
}

/**
 * Validates mirror content under the minor rule. headerMinor is the envelope's
 * mirror_schema_minor and readerMinor the highest minor the caller reads. With headerMinor <=
 * readerMinor the content must have exactly the members of headerMinor. With headerMinor >
 * readerMinor the members up to readerMinor are required and strict, and anything else at the top
 * level or in tables is ignored. The first failure wins: the top level, then the tables in spec
 * order. Input is the content text, or its UTF-8 bytes (checked strictly; a BOM is refused).
 */
export function parseMirror(input: string | Uint8Array, headerMinor: number, readerMinor: number = supportedMinor): MirrorContent {
  let value: JsonValue;
  try {
    value = parseJson(typeof input === "string" ? input : decodeUtf8(input), "reject").value;
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw new SpecError("mirror.malformed", `not one strict JSON object: ${error.message}`, { cause: error });
    }
    throw error;
  }
  if (!isObject(value)) {
    throw malformed("not a JSON object");
  }
  const exact = headerMinor <= readerMinor;
  const minor = Math.min(headerMinor, readerMinor);
  const top = ["anchors", "base_currency", "interface_language", "tables"];
  if (minor >= 2) {
    top.push("inbox");
  }
  checkMembers(value, exact, top, "top level");

  const baseCurrency = readString(value, "base_currency");
  if (baseCurrency === undefined || !currencyPattern.test(baseCurrency)) {
    throw malformed("base_currency");
  }
  const interfaceLanguage = readString(value, "interface_language");
  if (interfaceLanguage === undefined || !languages.has(interfaceLanguage)) {
    throw malformed("interface_language");
  }
  const anchors = readAnchors(value.anchors);
  const inbox = minor >= 2 ? readInbox(value.inbox) : null;

  const tableObject = value.tables;
  if (!isObject(tableObject)) {
    throw malformed("tables is not an object");
  }
  const known = tablesFor(minor);
  checkMembers(tableObject, exact, known.map((t) => t.name), "tables");
  const rows: Record<string, Row[]> = {};
  for (const table of known) {
    rows[table.name] = readRows(table, tableObject[table.name]);
  }

  return { baseCurrency, interfaceLanguage, anchors, inbox, tables: rows };
}
