// Reports ported from ledgernode:
// - Reports/LedgerReportingQueries+Payees.swift
// - Reports/LedgerReportingQueries+FirstRecord.swift
// - Reports/LedgerReportingQueries+YearOverYear.swift
// Row mapping is Swift's.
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
  firstSpendingRecordDateSql,
  payeeActivitySql,
  payeeMonthlyActivitySql,
  withoutPayeeNetSpendingSql,
  yearOverYearCategoryActivitySql,
} from "./payeeQueries";
import {
  bindWindow,
  type CategoryIcon,
  type CategorySystemRole,
  type CategoryTint,
  categoryIcons,
  categorySystemRoles,
  categoryTints,
  lenient,
  type ReportingWindow,
} from "./reportingReports";
import { defineReport } from "./spec";
import { assertCurrencyCode, assertDateRange } from "./validate";

export interface PayeeActivity {
  readonly payeeID: string;
  readonly name: string;
  readonly isDeleted: boolean;
  readonly netSpendingMinor: Int;
  readonly transactionCount: Int;
}

const sampleWindow: ReportingWindow = {
  currency: "EUR",
  startDate: "2026-09-01",
  endDateExclusive: "2026-10-01",
};

/** Swift `payeeActivity`: net spending per payee (refunds subtract), in the SQL's order. */
export const payeeActivity = defineReport({
  sql: payeeActivitySql,
  bind: bindWindow,
  map: (rows, columns): readonly PayeeActivity[] => {
    const at = columnIndexes(columns, ["id", "name", "is_deleted", "net_spending_minor", "transaction_count"]);

    return rows.map((row) => ({
      payeeID: textColumn(row, at.id, "id"),
      name: textColumn(row, at.name, "name"),
      isDeleted: boolFromInt(row, at.is_deleted, "is_deleted"),
      netSpendingMinor: intColumn(row, at.net_spending_minor, "net_spending_minor"),
      transactionCount: intColumn(row, at.transaction_count, "transaction_count"),
    }));
  },
  sampleParams: sampleWindow,
});

/** Swift `withoutPayeeNetSpending`: net spending of payee-less expenses and refunds; 0 when no row. */
export const withoutPayeeNetSpending = defineReport({
  sql: withoutPayeeNetSpendingSql,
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

export interface PayeeMonthlyWindow {
  readonly payeeID: string;
  readonly currency: string;
  readonly startDate: string;
  readonly endDateExclusive: string;
}

export interface PayeeMonthlyActivity {
  /** `YYYY-MM`. */
  readonly month: string;
  readonly netSpendingMinor: Int;
  readonly transactionCount: Int;
}

/** Swift `payeeMonthlyActivity`: one payee's net spending per month, ascending. */
export const payeeMonthlyActivity = defineReport({
  sql: payeeMonthlyActivitySql,
  bind: (params: PayeeMonthlyWindow) => {
    assertCurrencyCode(params.currency);
    assertDateRange(params.startDate, params.endDateExclusive);

    return [params.currency, params.payeeID, params.startDate, params.endDateExclusive];
  },
  map: (rows, columns): readonly PayeeMonthlyActivity[] => {
    const at = columnIndexes(columns, ["month", "net_spending_minor", "transaction_count"]);

    return rows.map((row) => ({
      month: textColumn(row, at.month, "month"),
      netSpendingMinor: intColumn(row, at.net_spending_minor, "net_spending_minor"),
      transactionCount: intColumn(row, at.transaction_count, "transaction_count"),
    }));
  },
  sampleParams: {
    payeeID: "1B676976-85C5-4E10-AD95-8673FF4B024F",
    currency: "EUR",
    startDate: "2025-10-01",
    endDateExclusive: "2026-10-01",
  },
});

/** Swift `firstSpendingRecordDate`: earliest reporting date of an expense or refund in `currency`, or null. */
export const firstSpendingRecordDate = defineReport({
  sql: firstSpendingRecordDateSql,
  bind: (params: { readonly currency: string }) => {
    assertCurrencyCode(params.currency);

    return [params.currency];
  },
  map: (rows): string | null => {
    const row = rows[0];
    if (row === undefined) {
      return null;
    }

    // The single column has no alias in the Swift SQL (`SELECT MIN(...)`), so read it by position.
    return optionalText(row, 0, "first_spending_record_date");
  },
  sampleParams: { currency: "EUR" },
});

export interface YearOverYearCategoryWindow {
  readonly currency: string;
  readonly thisStartDate: string;
  readonly thisEndDateExclusive: string;
  readonly lastStartDate: string;
  readonly lastEndDateExclusive: string;
}

export interface YearOverYearCategoryActivity {
  readonly categoryID: string;
  readonly name: string;
  readonly systemRole: CategorySystemRole | null;
  readonly isArchived: boolean;
  readonly icon: CategoryIcon | null;
  readonly tint: CategoryTint | null;
  readonly thisPeriodMinor: Int;
  readonly lastPeriodMinor: Int;
}

/** Swift `yearOverYearCategoryActivity`: net spending per expense category in two ranges, by category ID. */
export const yearOverYearCategoryActivity = defineReport({
  sql: yearOverYearCategoryActivitySql,
  bind: (params: YearOverYearCategoryWindow) => {
    assertCurrencyCode(params.currency);
    assertDateRange(params.thisStartDate, params.thisEndDateExclusive);
    assertDateRange(params.lastStartDate, params.lastEndDateExclusive);

    return [
      params.thisStartDate,
      params.thisEndDateExclusive,
      params.lastStartDate,
      params.lastEndDateExclusive,
      params.currency,
      params.thisStartDate,
      params.thisEndDateExclusive,
      params.lastStartDate,
      params.lastEndDateExclusive,
    ];
  },
  map: (rows, columns): readonly YearOverYearCategoryActivity[] => {
    const at = columnIndexes(columns, [
      "id",
      "name",
      "system_role",
      "is_archived",
      "icon_name",
      "tint_name",
      "this_period_minor",
      "last_period_minor",
    ]);

    return rows.map((row) => ({
      categoryID: textColumn(row, at.id, "id"),
      name: textColumn(row, at.name, "name"),
      systemRole: lenient(categorySystemRoles, optionalText(row, at.system_role, "system_role")),
      isArchived: boolFromInt(row, at.is_archived, "is_archived"),
      icon: lenient(categoryIcons, optionalText(row, at.icon_name, "icon_name")),
      tint: lenient(categoryTints, optionalText(row, at.tint_name, "tint_name")),
      thisPeriodMinor: intColumn(row, at.this_period_minor, "this_period_minor"),
      lastPeriodMinor: intColumn(row, at.last_period_minor, "last_period_minor"),
    }));
  },
  sampleParams: {
    currency: "EUR",
    thisStartDate: "2026-09-01",
    thisEndDateExclusive: "2026-10-01",
    lastStartDate: "2025-09-01",
    lastEndDateExclusive: "2025-10-01",
  },
});
