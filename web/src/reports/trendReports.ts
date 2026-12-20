// Reports ported from ledgernode Reports/ReportsTrendReadQueries.swift. The activity query returns
// raw ledger-entry facts on purpose (Swift's service does the checked arithmetic); the fold over
// them is ln-web's own helper in trend.ts.
import { boolFromInt, columnIndexes, type Int, intColumn, optionalText, textColumn } from "./columns";
import {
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
import { trendCategoryMetadataSql, trendEarliestYearSql, trendLedgerActivitySql } from "./trendQueries";
import { assertCurrencyCode, assertDateRange, isLocalDate } from "./validate";
import { ReportParamError } from "./errors";

export interface TrendThrough {
  readonly currency: string;
  /** Inclusive upper bound, `YYYY-MM-DD`. */
  readonly throughDate: string;
}

/** ln-web's own guard (the Swift queries do not validate): currency code and a real local date. */
function bindThrough(params: TrendThrough): readonly [string, string] {
  assertCurrencyCode(params.currency);
  if (!isLocalDate(params.throughDate)) {
    throw new ReportParamError("invalidDateRange", `invalid date: ${params.throughDate}`);
  }

  return [params.currency, params.throughDate];
}

const sampleThrough: TrendThrough = { currency: "EUR", throughDate: "2026-10-31" };

export interface TrendCategoryMetadata {
  readonly id: string;
  readonly name: string;
  /** `categories.kind`, 'expense' or 'income' (a plain String in Swift). */
  readonly kind: string;
  readonly systemRole: CategorySystemRole | null;
  readonly isArchived: boolean;
  readonly icon: CategoryIcon | null;
  readonly tint: CategoryTint | null;
}

/** Swift `reportsTrendCategoryMetadata`: unarchived categories plus archived ones with activity. */
export const trendCategoryMetadata = defineReport({
  sql: trendCategoryMetadataSql,
  bind: bindThrough,
  map: (rows, columns): readonly TrendCategoryMetadata[] => {
    const at = columnIndexes(columns, ["id", "name", "kind", "system_role", "is_archived", "icon_name", "tint_name"]);

    return rows.map((row) => ({
      id: textColumn(row, at.id, "id"),
      name: textColumn(row, at.name, "name"),
      kind: textColumn(row, at.kind, "kind"),
      systemRole: lenient(categorySystemRoles, optionalText(row, at.system_role, "system_role")),
      isArchived: boolFromInt(row, at.is_archived, "is_archived"),
      icon: lenient(categoryIcons, optionalText(row, at.icon_name, "icon_name")),
      tint: lenient(categoryTints, optionalText(row, at.tint_name, "tint_name")),
    }));
  },
  sampleParams: sampleThrough,
});

/** Swift `reportsTrendEarliestYear`: `YYYY` of the first category activity, or null when none. */
export const trendEarliestYear = defineReport({
  sql: trendEarliestYearSql,
  bind: bindThrough,
  map: (rows, columns): string | null => {
    const row = rows[0];
    if (row === undefined) {
      return null;
    }

    // The single column has no alias in the Swift SQL (`MIN(substr(...))`), so read it by position.
    return optionalText(row, 0, "earliest_year");
  },
  sampleParams: sampleThrough,
});

export interface TrendLedgerActivity {
  readonly categoryID: string;
  /** 'expense_category' or 'income_category'. */
  readonly ledgerAccountKind: string;
  /** `YYYY-MM`. */
  readonly month: string;
  /** 'debit' or 'credit'. */
  readonly side: string;
  readonly amountMinor: Int;
}

/** Swift `reportsTrendLedgerActivity`: one row per ledger entry, ordered by month, category, entry id. */
export const trendLedgerActivity = defineReport({
  sql: trendLedgerActivitySql,
  bind: (params: ReportingWindow) => {
    assertCurrencyCode(params.currency);
    assertDateRange(params.startDate, params.endDateExclusive);

    return [params.currency, params.startDate, params.endDateExclusive];
  },
  map: (rows, columns): readonly TrendLedgerActivity[] => {
    const at = columnIndexes(columns, ["category_id", "ledger_account_kind", "month", "side", "amount_minor"]);

    return rows.map((row) => ({
      categoryID: textColumn(row, at.category_id, "category_id"),
      ledgerAccountKind: textColumn(row, at.ledger_account_kind, "ledger_account_kind"),
      month: textColumn(row, at.month, "month"),
      side: textColumn(row, at.side, "side"),
      amountMinor: intColumn(row, at.amount_minor, "amount_minor"),
    }));
  },
  sampleParams: { startDate: "2025-11-01", endDateExclusive: "2026-02-01", currency: "EUR" },
});
