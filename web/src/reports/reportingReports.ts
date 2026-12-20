// Reports ported from ledgernode Reports/LedgerReportingQueries.swift: categoryActivity,
// monthlyNetSpending, spendingTotal and incomeTotal. Row mapping is Swift's.
import {
  boolFromInt,
  columnIndexes,
  type Int,
  intColumn,
  optionalInt,
  optionalText,
  textColumn,
} from "./columns";
import {
  categoryActivitySql,
  incomeTotalSql,
  monthlyNetSpendingSql,
  spendingTotalSql,
} from "./reportingQueries";
import { defineReport } from "./spec";
import { assertCurrencyCode, assertDateRange } from "./validate";

export interface ReportingWindow {
  readonly startDate: string;
  readonly endDateExclusive: string;
  readonly currency: string;
}

/**
 * Positional arguments in Swift's order. The validation is ln-web's own guard: the Swift functions
 * do not validate (their callers do), but a bad window here should fail before any query.
 */
export function bindWindow(params: ReportingWindow): readonly [string, string, string] {
  assertCurrencyCode(params.currency);
  assertDateRange(params.startDate, params.endDateExclusive);

  return [params.currency, params.startDate, params.endDateExclusive];
}

const sampleWindow: ReportingWindow = { startDate: "2025-12-01", endDateExclusive: "2026-01-01", currency: "EUR" };

/** `ParserCategorySystemRole` raw values (Parser/ParserDomain.swift). */
export const categorySystemRoles = ["uncategorized_expense", "uncategorized_income"] as const;
/** `LocalSetupCategoryIcon` raw values (Setup/LocalSetupCategoryAppearance.swift). */
export const categoryIcons = [
  "cart.fill",
  "fork.knife",
  "car.fill",
  "airplane",
  "cross.case.fill",
  "house.fill",
  "bolt.fill",
  "ticket.fill",
  "bag.fill",
  "creditcard.fill",
  "tag.fill",
  "shippingbox.fill",
  "pawprint.fill",
  "graduationcap.fill",
  "gift.fill",
  "figure.run",
  "gamecontroller.fill",
  "phone.fill",
] as const;
/** `LocalSetupCategoryTint` raw values (Setup/LocalSetupCategoryAppearance.swift). */
export const categoryTints = [
  "red",
  "orange",
  "yellow",
  "green",
  "mint",
  "teal",
  "blue",
  "indigo",
  "purple",
  "pink",
  "brown",
] as const;

export type CategorySystemRole = (typeof categorySystemRoles)[number];
export type CategoryIcon = (typeof categoryIcons)[number];
export type CategoryTint = (typeof categoryTints)[number];

/** Swift `flatMap(Enum.init(rawValue:))`: NULL or an unknown value becomes null, never an error. */
export function lenient<const T extends string>(allowed: readonly T[], raw: string | null): T | null {
  return allowed.find((value) => value === raw) ?? null;
}

export interface CategoryActivity {
  readonly categoryID: string;
  readonly name: string;
  readonly currency: string;
  readonly netSpendingMinor: Int;
  readonly transactionCount: Int;
  readonly systemRole: CategorySystemRole | null;
  readonly isArchived: boolean;
  readonly icon: CategoryIcon | null;
  readonly tint: CategoryTint | null;
}

/** Swift `categoryActivity`: expense-category totals (refunds subtract), in the SQL's order. */
export const categoryActivity = defineReport({
  sql: categoryActivitySql,
  bind: bindWindow,
  map: (rows, columns): readonly CategoryActivity[] => {
    const at = columnIndexes(columns, [
      "id",
      "name",
      "system_role",
      "is_archived",
      "icon_name",
      "tint_name",
      "currency",
      "net_spending_minor",
      "transaction_count",
    ]);

    return rows.map((row) => ({
      categoryID: textColumn(row, at.id, "id"),
      name: textColumn(row, at.name, "name"),
      currency: textColumn(row, at.currency, "currency"),
      netSpendingMinor: intColumn(row, at.net_spending_minor, "net_spending_minor"),
      transactionCount: intColumn(row, at.transaction_count, "transaction_count"),
      systemRole: lenient(categorySystemRoles, optionalText(row, at.system_role, "system_role")),
      isArchived: boolFromInt(row, at.is_archived, "is_archived"),
      icon: lenient(categoryIcons, optionalText(row, at.icon_name, "icon_name")),
      tint: lenient(categoryTints, optionalText(row, at.tint_name, "tint_name")),
    }));
  },
  sampleParams: sampleWindow,
});

export interface MonthlyNetSpending {
  /** `YYYY-MM`. */
  readonly month: string;
  readonly netSpendingMinor: Int;
}

/** Swift `monthlyNetSpending`: one row per month with activity, ascending. */
export const monthlyNetSpending = defineReport({
  sql: monthlyNetSpendingSql,
  bind: bindWindow,
  map: (rows, columns): readonly MonthlyNetSpending[] => {
    const at = columnIndexes(columns, ["month", "net_spending_minor"]);

    return rows.map((row) => ({
      month: textColumn(row, at.month, "month"),
      netSpendingMinor: intColumn(row, at.net_spending_minor, "net_spending_minor"),
    }));
  },
  sampleParams: { startDate: "2025-07-01", endDateExclusive: "2026-07-01", currency: "EUR" },
});

/** Swift `spendingTotal`: refunds subtract; 0 when there is no row (`?? 0`). */
export const spendingTotal = defineReport({
  sql: spendingTotalSql,
  bind: bindWindow,
  map: (rows, columns): Int => {
    const row = rows[0];
    if (row === undefined) {
      return 0;
    }

    return optionalInt(row, columnIndexes(columns, ["spending_minor"]).spending_minor, "spending_minor") ?? 0;
  },
  sampleParams: sampleWindow,
});

/** Swift `incomeTotal`: 0 when there is no row (`?? 0`). */
export const incomeTotal = defineReport({
  sql: incomeTotalSql,
  bind: bindWindow,
  map: (rows, columns): Int => {
    const row = rows[0];
    if (row === undefined) {
      return 0;
    }

    return optionalInt(row, columnIndexes(columns, ["income_minor"]).income_minor, "income_minor") ?? 0;
  },
  sampleParams: sampleWindow,
});
