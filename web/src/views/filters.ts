// The Transactions view's filters: the closed lists of fields and operators, what makes a filter
// complete, the date presets, and the session state (signals). It holds no SQL: transactionsQuery.ts
// turns a filter into SQL, and never puts a value into the SQL text.
import { signal } from "@preact/signals";

export const fieldIds = ["date", "account", "category", "payee", "amount", "note", "tag", "type", "currency"] as const;
export type FieldId = (typeof fieldIds)[number];

/** The operators of each field (M37's table). */
export const operatorsByField = {
  date: ["is", "before", "after", "between"],
  account: ["oneOf", "notOneOf"],
  category: ["oneOf", "notOneOf", "uncategorized"],
  payee: ["oneOf", "contains"],
  amount: ["equals", "moreThan", "lessThan", "between"],
  note: ["contains", "doesNotContain"],
  tag: ["hasAny", "hasNone"],
  type: ["oneOf"],
  currency: ["is"],
} as const satisfies Record<FieldId, readonly string[]>;

export type OperatorId = (typeof operatorsByField)[FieldId][number];

export const transactionTypes = [
  "expense",
  "income",
  "refund",
  "transfer",
  "balance_adjustment",
  "opening_balance",
] as const;
export type TransactionType = (typeof transactionTypes)[number];

export const datePresets = ["thisMonth", "lastMonth", "last3Months", "thisYear"] as const;
export type DatePreset = (typeof datePresets)[number];

/** The types offered as one-tap chips above the list; the rest stay in "Add filter". */
export const quickTypes = ["expense", "income", "refund", "transfer"] as const satisfies readonly TransactionType[];
export type QuickType = (typeof quickTypes)[number];

/**
 * One chip. `values` are ids (account, category, payee, tag), ISO dates, amounts as typed, text, a
 * transaction type or a currency code, depending on the field; a "between" has two. `labels` are
 * the names to show for ids, and `preset` marks a date range that came from a preset.
 */
export interface Filter {
  readonly key: number;
  readonly field: FieldId;
  readonly op: OperatorId;
  readonly values: readonly string[];
  readonly labels?: readonly string[];
  readonly preset?: DatePreset;
  /**
   * Set by `#/transactions?account=<id>`: the one "Account is <name>" chip the
   * route stands for. Editing or removing it drops the route's parameter.
   */
  readonly fromRoute?: boolean;
}

export type NewFilter = Omit<Filter, "key">;

export function isOperatorOf(field: FieldId, op: string): op is OperatorId {
  return (operatorsByField[field] as readonly string[]).includes(op);
}

/** Amounts are compared in ten-thousandths of a unit, which covers every currency's minor unit. */
export const amountScale = 10_000;

/** "12", "12.5" or "12,50" as an integer count of ten-thousandths (120000, 125000); null if not an amount. */
export function parseAmount(text: string): number | null {
  const match = /^(\d{1,12})(?:[.,](\d{1,4}))?$/.exec(text.trim());
  if (match === null) {
    return null;
  }
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(4, "0"));

  return whole * amountScale + fraction;
}

const isoDate = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(text: string): boolean {
  const match = isoDate.exec(text);
  if (match === null) {
    return false;
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));

  return date.toISOString().slice(0, 10) === text;
}

function validValue(field: FieldId, value: string): boolean {
  switch (field) {
    case "date":
      return isIsoDate(value);
    case "amount":
      return parseAmount(value) !== null;
    case "type":
      return (transactionTypes as readonly string[]).includes(value);
    case "currency":
      return /^[A-Z]{3}$/.test(value);
    case "note":
    case "payee":
      return value.trim() !== "";
    default:
      return value !== "";
  }
}

/** Whether a filter can run: a known operator, the right number of values, each of them valid. */
export function isComplete(filter: NewFilter): boolean {
  if (!isOperatorOf(filter.field, filter.op)) {
    return false;
  }
  const { field, op, values } = filter;
  if (op === "uncategorized") {
    return values.length === 0;
  }
  if (op === "between") {
    return values.length === 2 && values.every((value) => validValue(field, value));
  }
  const single = field === "date" || field === "currency" || op === "contains" || op === "doesNotContain" || op === "equals" || op === "moreThan" || op === "lessThan";

  return values.length >= 1 && (!single || values.length === 1) && values.every((value) => validValue(field, value));
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** The first and last day (inclusive) of a preset, given today's date as YYYY-MM-DD. */
export function presetRange(preset: DatePreset, today: string): readonly [string, string] {
  const match = isoDate.exec(today);
  if (match === null || !isIsoDate(today)) {
    throw new Error(`invalid date: ${JSON.stringify(today)}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const monthEnd = (y: number, m: number): string => {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate(); // day 0 of the next month
    return `${String(y).padStart(4, "0")}-${pad(m)}-${pad(last)}`;
  };
  const monthStart = (y: number, m: number): string => `${String(y).padStart(4, "0")}-${pad(m)}-01`;
  // Months counted from year 0, so subtracting crosses a year boundary without special cases.
  const shifted = (back: number): readonly [number, number] => {
    const index = year * 12 + (month - 1) - back;

    return [Math.floor(index / 12), (index % 12) + 1];
  };
  switch (preset) {
    case "thisMonth":
      return [monthStart(year, month), monthEnd(year, month)];
    case "lastMonth": {
      const [y, m] = shifted(1);

      return [monthStart(y, m), monthEnd(y, m)];
    }
    case "last3Months": {
      // This month and the two before it.
      const [y, m] = shifted(2);

      return [monthStart(y, m), monthEnd(year, month)];
    }
    case "thisYear":
      return [monthStart(year, 1), monthEnd(year, 12)];
  }
}

/** Today in the browser's own calendar, as YYYY-MM-DD. */
export function todayLocal(now: Date = new Date()): string {
  return `${String(now.getFullYear()).padStart(4, "0")}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// ---- Session state (kept while the page is open, lost on a reload or a lock) ----

export const pageSize = 200;

export type SortKey = "date" | "amount" | "payee";
export interface SortChoice {
  readonly key: SortKey;
  readonly direction: "ascending" | "descending";
}

export const defaultSort: SortChoice = { key: "date", direction: "descending" };

export const filters = signal<readonly Filter[]>([]);
/** The type chips pressed (none pressed: every type), in `quickTypes` order. */
export const typeChoice = signal<readonly QuickType[]>([]);
/** The period chip pressed, if any. */
export const periodChoice = signal<DatePreset | null>(null);
export const searchText = signal("");
export const sortChoice = signal<SortChoice>(defaultSort);
/** How many rows are rendered; "Show more" adds a page, and any change of query starts again at one. */
export const rowLimit = signal(pageSize);

let nextKey = 1;

export function addFilter(filter: NewFilter): void {
  filters.value = [...filters.value, { ...filter, key: nextKey++ }];
  rowLimit.value = pageSize;
}

export function removeFilter(key: number): void {
  filters.value = filters.value.filter((filter) => filter.key !== key);
  rowLimit.value = pageSize;
}

/** Puts an edited filter where the old one was, so the chips keep their order. */
export function replaceFilter(key: number, filter: NewFilter): void {
  filters.value = filters.value.map((old) => (old.key === key ? { ...filter, key } : old));
  rowLimit.value = pageSize;
}

/** Presses or releases a type chip; several may be pressed at once. */
export function toggleType(type: QuickType): void {
  const pressed = typeChoice.value;
  typeChoice.value = quickTypes.filter((candidate) => (candidate === type) !== pressed.includes(candidate));
  rowLimit.value = pageSize;
}

/** Presses a period chip, releasing the others; pressing the one already pressed releases it. */
export function choosePeriod(preset: DatePreset): void {
  periodChoice.value = periodChoice.value === preset ? null : preset;
  rowLimit.value = pageSize;
}

/** Whether anything narrows the list: a chip, a filter or the search. */
export function anythingActive(): boolean {
  return filters.value.length > 0 || typeChoice.value.length > 0 || periodChoice.value !== null || searchText.value !== "";
}

/**
 * Shows exactly one account (RD6): the session's filters become one "Account is <name>" chip, and
 * the search, the type chips and the period chip are cleared.
 */
export function showAccount(id: string, name: string): void {
  filters.value = [{ key: nextKey++, field: "account", op: "oneOf", values: [id], labels: [name], fromRoute: true }];
  typeChoice.value = [];
  periodChoice.value = null;
  searchText.value = "";
  rowLimit.value = pageSize;
}

/** The route's account chip, if the filters hold it for `id`. */
export function routeFilterFor(id: string, active: readonly Filter[]): Filter | undefined {
  return active.find((filter) => filter.fromRoute === true && filter.values[0] === id);
}

export function clearAll(): void {
  filters.value = [];
  typeChoice.value = [];
  periodChoice.value = null;
  searchText.value = "";
  rowLimit.value = pageSize;
}

/**
 * The filters the type and period chips stand for, to run ahead of the ones built by hand. Their
 * keys are negative so they never meet a built filter's key.
 */
export function quickFilters(types: readonly QuickType[], period: DatePreset | null, today: string): readonly Filter[] {
  const quick: Filter[] = [];
  if (types.length > 0) {
    quick.push({ key: -1, field: "type", op: "oneOf", values: types });
  }
  if (period !== null) {
    quick.push({ key: -2, field: "date", op: "between", values: presetRange(period, today), preset: period });
  }

  return quick;
}

export function setSearch(text: string): void {
  searchText.value = text;
  rowLimit.value = pageSize;
}

/** Sorts by `key`; on the column already in use it flips the direction. Dates and amounts start newest/largest first. */
export function chooseSort(key: SortKey): void {
  const current = sortChoice.value;
  if (current.key === key) {
    sortChoice.value = { key, direction: current.direction === "ascending" ? "descending" : "ascending" };
  } else {
    sortChoice.value = { key, direction: key === "payee" ? "ascending" : "descending" };
  }
  rowLimit.value = pageSize;
}

export function showMore(): void {
  rowLimit.value += pageSize;
}
