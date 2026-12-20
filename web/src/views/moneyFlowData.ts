// Data for the money flow Sankey: income per income category and net spending per expense category
// in a period, transfers out of the period's spending accounts, top payees for a picked flow, and
// largest-remainder rounding for the per-100 bar. Not ported from Swift.
import { queryOf } from "../entry/choices";
import type { Int } from "../reports/columns";
import { ReportOverflowError } from "../reports/errors";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { foldTrendActivity, int64Max, int64Min } from "../reports/trend";
import { assertCurrencyCode, assertDateRange } from "../reports/validate";
import { type CategoryPayee, loadCategoryBreakdown, loadCategoryPayees } from "./categoriesData";

export interface FlowCategory {
  readonly categoryID: string;
  readonly name: string;
  /** Net amount in the period; a category with 0 or less cannot be drawn in a Sankey. */
  readonly netMinor: Int;
}

export interface MoneyFlow {
  /** Every income category with activity in the period, in the metadata's (id) order. */
  readonly income: readonly FlowCategory[];
  /** Every expense category with activity in the period, largest first (the report's order). */
  readonly spending: readonly FlowCategory[];
  /** `incomeTotal` and `spendingTotal` over the period. */
  readonly incomeTotalMinor: Int;
  readonly spendingTotalMinor: Int;
  /** Sum of the spending categories with a negative net (refunds exceeding spending), as a positive number: extra sources. */
  readonly refundsMinor: Int;
  /** Sum of the income categories with a negative net, as a positive number: extra sinks. */
  readonly reversalsMinor: Int;
  /** `incomeTotal - spendingTotal` when positive, else 0: the "Not spent" sink. */
  readonly notSpentMinor: Int;
  /** `spendingTotal - incomeTotal` when positive, else 0: the "From savings" source. */
  readonly shortfallMinor: Int;
  /** Sum of transfers out of the period's spending accounts into non-spending accounts (R29). */
  readonly transfersOutMinor: Int;
  /** Category ids in the Spending view's order, for `categoryColour`. */
  readonly colourOrder: readonly string[];
}

function toInt(value: bigint): Int {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

function toBigIntChecked(raw: unknown): bigint {
  const value = typeof raw === "bigint" ? raw : typeof raw === "number" && Number.isInteger(raw) ? BigInt(raw) : null;
  if (value === null || value < int64Min || value > int64Max) {
    throw new ReportOverflowError();
  }

  return value;
}

/**
 * Sum of transfers out of accounts that had spending in the period into accounts that did not
 * (website-only query, RD7). Shown on Money flow only when non-zero.
 */
const transfersOutSql = `
WITH spending_accounts AS (
    SELECT DISTINCT t.account_id
    FROM transactions t
    LEFT JOIN transaction_reporting_dates trd ON trd.transaction_id = t.id
    WHERE t.currency = ?
      AND t.type IN ('expense', 'refund')
      AND COALESCE(trd.reporting_date, t.transaction_date) >= ?
      AND COALESCE(trd.reporting_date, t.transaction_date) < ?
)
SELECT COALESCE(SUM(t.amount_minor), 0) AS total_minor
FROM transactions t
LEFT JOIN transaction_reporting_dates trd ON trd.transaction_id = t.id
WHERE t.type = 'transfer'
  AND t.currency = ?
  AND COALESCE(trd.reporting_date, t.transaction_date) >= ?
  AND COALESCE(trd.reporting_date, t.transaction_date) < ?
  AND t.account_id IN (SELECT account_id FROM spending_accounts)
  AND (t.to_account_id IS NULL OR t.to_account_id NOT IN (SELECT account_id FROM spending_accounts))`;

async function loadTransfersOut(
  client: ReportClient,
  currency: string,
  period: { readonly startDate: string; readonly endDateExclusive: string },
): Promise<bigint> {
  assertCurrencyCode(currency);
  assertDateRange(period.startDate, period.endDateExclusive);
  const rows = await queryOf(client)(transfersOutSql, [
    currency,
    period.startDate,
    period.endDateExclusive,
    currency,
    period.startDate,
    period.endDateExclusive,
  ]);

  return toBigIntChecked(rows[0]?.["total_minor"] ?? 0);
}

/** `null` when the period has neither income nor spending. */
export async function loadMoneyFlow(
  client: ReportClient,
  currency: string,
  period: { readonly startDate: string; readonly endDateExclusive: string },
): Promise<MoneyFlow | null> {
  const window = { ...period, currency };
  const [activity, metadata, incomeTotal, spending, transfersOut] = await Promise.all([
    runReport(client, "trendLedgerActivity", window),
    runReport(client, "trendCategoryMetadata", { currency, throughDate: period.endDateExclusive }),
    runReport(client, "incomeTotal", window),
    loadCategoryBreakdown(client, currency, period),
    loadTransfersOut(client, currency, period),
  ]);

  const perCategory = new Map<string, bigint>();
  for (const net of foldTrendActivity(activity)) {
    if (net.ledgerAccountKind === "income_category") {
      perCategory.set(net.categoryID, (perCategory.get(net.categoryID) ?? 0n) + BigInt(net.netMinor));
    }
  }
  const income: FlowCategory[] = [];
  for (const category of metadata) {
    const net = perCategory.get(category.id);
    if (net !== undefined) {
      perCategory.delete(category.id);
      income.push({ categoryID: category.id, name: category.name, netMinor: toInt(net) });
    }
  }
  if (perCategory.size > 0) {
    throw new Error(`income in categories the category metadata does not list: ${[...perCategory.keys()].join(", ")}`);
  }
  const spendingRows: FlowCategory[] = (spending?.rows ?? []).map((row) => ({
    categoryID: row.categoryID,
    name: row.name,
    netMinor: row.netSpendingMinor,
  }));
  if (income.length === 0 && spendingRows.length === 0) {
    return null;
  }

  const negatives = (rows: readonly FlowCategory[]): bigint =>
    rows.reduce((sum, row) => (BigInt(row.netMinor) < 0n ? sum - BigInt(row.netMinor) : sum), 0n);
  const spendingTotal = BigInt(spending?.totalMinor ?? 0);
  // Sources: income categories (net > 0), refund categories, savings. Sinks: spending categories
  // (net > 0), income reversals, not spent. Both sides total incomeTotal + refunds + shortfall,
  // because incomeTotal - spendingTotal is the difference of the two category sums.
  const left = BigInt(incomeTotal) - spendingTotal;

  return {
    income,
    spending: spendingRows,
    incomeTotalMinor: incomeTotal,
    spendingTotalMinor: toInt(spendingTotal),
    refundsMinor: toInt(negatives(spendingRows)),
    reversalsMinor: toInt(negatives(income)),
    notSpentMinor: toInt(left > 0n ? left : 0n),
    shortfallMinor: toInt(left < 0n ? -left : 0n),
    transfersOutMinor: toInt(transfersOut),
    colourOrder: spending?.colourOrder ?? [],
  };
}

const incomePayeesSql = `
SELECT
    t.payee_id AS payee_id,
    p.name AS payee_name,
    SUM(CASE e.side WHEN 'credit' THEN e.amount_minor ELSE -e.amount_minor END) AS amount_minor,
    COUNT(DISTINCT t.id) AS transaction_count
FROM ledger_entries e
JOIN ledger_accounts la ON la.id = e.ledger_account_id
JOIN transactions t ON t.id = e.transaction_id
LEFT JOIN transaction_reporting_dates trd ON trd.transaction_id = t.id
LEFT JOIN payees p ON p.id = t.payee_id
WHERE la.kind = 'income_category'
    AND la.category_id = ?
    AND la.currency = ?
    AND t.type = 'income'
    AND COALESCE(trd.reporting_date, t.transaction_date) >= ?
    AND COALESCE(trd.reporting_date, t.transaction_date) < ?
GROUP BY t.payee_id, p.name`;

/** Top payees for a picked Money flow category (`expense` or `income`), largest magnitude first. */
export async function loadFlowPayees(
  client: ReportClient,
  params: {
    readonly kind: "expense" | "income";
    readonly categoryID: string;
    readonly currency: string;
    readonly startDate: string;
    readonly endDateExclusive: string;
  },
): Promise<readonly CategoryPayee[]> {
  if (params.kind === "expense") {
    return loadCategoryPayees(client, params);
  }
  assertCurrencyCode(params.currency);
  assertDateRange(params.startDate, params.endDateExclusive);
  const rows = await queryOf(client)(incomePayeesSql, [params.categoryID, params.currency, params.startDate, params.endDateExclusive]);
  const out: CategoryPayee[] = [];
  for (const row of rows) {
    out.push({
      payeeID: typeof row["payee_id"] === "string" ? row["payee_id"] : null,
      name: typeof row["payee_name"] === "string" ? row["payee_name"] : null,
      amountMinor: toBigIntChecked(row["amount_minor"]),
      transactionCount: Number(row["transaction_count"] ?? 0),
    });
  }
  out.sort((a, b) => {
    if (a.amountMinor !== b.amountMinor) {
      return a.amountMinor > b.amountMinor ? -1 : 1;
    }
    const na = a.name ?? "";
    const nb = b.name ?? "";

    return na < nb ? -1 : na > nb ? 1 : 0;
  });

  return out;
}

export interface PerHundredInput {
  readonly id: string;
  readonly label: string;
  readonly amountMinor: bigint;
  readonly colour: string;
}

export interface PerHundredPart extends PerHundredInput {
  /** Integer units out of 100; the parts always sum to 100. */
  readonly units: number;
}

/**
 * Largest-remainder rounding (Hamilton method) to 100 integer units (Design details, Money flow).
 * Non-positive items are dropped; returns an empty array when no positive item exists.
 */
export function perHundred<T extends PerHundredInput>(items: readonly T[]): readonly (T & { readonly units: number })[] {
  const positive = items.filter((item) => item.amountMinor > 0n);
  const total = positive.reduce((sum, item) => sum + item.amountMinor, 0n);
  if (total <= 0n) {
    return [];
  }
  const scored = positive.map((item, index) => {
    const scaled = item.amountMinor * 100n;

    return {
      item,
      index,
      units: Number(scaled / total),
      remainder: scaled % total,
    };
  });
  let left = 100 - scored.reduce((sum, entry) => sum + entry.units, 0);
  const byRemainder = [...scored].sort((a, b) => {
    if (a.remainder !== b.remainder) {
      return a.remainder > b.remainder ? -1 : 1;
    }
    if (a.item.amountMinor !== b.item.amountMinor) {
      return a.item.amountMinor > b.item.amountMinor ? -1 : 1;
    }

    return a.index - b.index;
  });
  for (let i = 0; i < left && i < byRemainder.length; i++) {
    byRemainder[i]!.units += 1;
  }

  return scored.map((entry) => ({ ...entry.item, units: entry.units }));
}
