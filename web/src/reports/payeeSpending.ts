// Computed reports ported from ledgernode:
// - Sources/LedgerNodeCore/Reports/PayeeSpendingReadService.swift (`allPayees`, `spendingRows`)
// - Sources/LedgerNodeCore/Reports/PayeeSpendingReadService+History.swift (`payeeHistory`, `roundedAverage`)
import type { Int } from "./columns";
import { ReportOverflowError } from "./errors";
import {
  firstSpendingRecordDateSql,
  payeeActivitySql,
  payeeMonthlyActivitySql,
  withoutPayeeNetSpendingSql,
} from "./payeeQueries";
import {
  firstSpendingRecordDate,
  type PayeeActivity,
  payeeActivity,
  payeeMonthlyActivity,
  withoutPayeeNetSpending,
} from "./payeeReports";
import { addMonths, twelveMonthRange } from "./reportingMonth";
import { spendingTotalSql } from "./reportingQueries";
import { bindWindow, type ReportingWindow, spendingTotal } from "./reportingReports";
import { defineComputedReport } from "./spec";
import { int64Max, int64Min, toInt } from "./trend";
import { assertCurrencyCode } from "./validate";

export interface PayeeSpendingSnapshot {
  readonly rows: readonly PayeeActivity[];
  readonly withoutPayeeNetSpendingMinor: Int;
  readonly netSpendingMinor: Int;
}

export interface PayeeSpendingTotal {
  readonly netSpendingMinor: Int;
  readonly transactionCount: Int;
}

export interface PayeeHistoryMonth {
  /** `YYYY-MM`. */
  readonly month: string;
  readonly netSpendingMinor: Int;
  readonly transactionCount: Int;
  readonly isCounted: boolean;
}

export interface PayeeHistoryParams {
  readonly payeeID: string;
  readonly currency: string;
  readonly endingMonth: string;
  readonly today: string;
}

export interface PayeeHistory {
  readonly startDate: string;
  readonly endDateExclusive: string;
  readonly endsInCurrentMonth: boolean;
  readonly months: readonly PayeeHistoryMonth[];
  readonly selectedMonth: PayeeSpendingTotal;
  readonly yearToDate: PayeeSpendingTotal;
  readonly twelveMonths: PayeeSpendingTotal;
  readonly firstRecordDate: string | null;
  readonly averagePerMonthMinor: Int | null;
}

/**
 * Case-insensitive comparison without locale dependence (T3): NFD-normalized lower-case UTF-16
 * code-unit order.
 */
export function compareCaseInsensitive(a: string, b: string): number {
  const left = a.normalize("NFD").toLowerCase();
  const right = b.normalize("NFD").toLowerCase();
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }

  return 0;
}

export function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }

  return 0;
}

export function checkedSum(values: readonly Int[]): bigint {
  let total = 0n;
  for (const value of values) {
    total += BigInt(value);
    if (total < int64Min || total > int64Max) {
      throw new ReportOverflowError();
    }
  }

  return total;
}

/** Swift `PayeeSpendingReadService.roundedAverage(_:over:)`: rounds half away from zero in BigInt. */
export function roundedAverage(total: bigint, months: number): Int {
  const divisor = BigInt(months);
  const quotient = total / divisor;
  const remainder = total % divisor;
  const absRemainder = remainder < 0n ? -remainder : remainder;
  if (absRemainder * 2n < divisor) {
    return toInt(quotient);
  }

  return toInt(total < 0n ? quotient - 1n : quotient + 1n);
}

/** Swift `PayeeSpendingReadService.spendingRows`: positive rows only, by amount DESC, name, ID. */
export function spendingRows(activity: readonly PayeeActivity[]): readonly PayeeActivity[] {
  return activity
    .filter((row) => BigInt(row.netSpendingMinor) > 0n)
    .sort((lhs, rhs) => {
      const leftNet = BigInt(lhs.netSpendingMinor);
      const rightNet = BigInt(rhs.netSpendingMinor);
      if (leftNet !== rightNet) {
        return leftNet > rightNet ? -1 : 1;
      }
      const byName = compareCaseInsensitive(lhs.name, rhs.name);
      if (byName !== 0) {
        return byName;
      }

      return compareCodeUnits(lhs.payeeID, rhs.payeeID);
    });
}

/** Swift `PayeeSpendingReadService.allPayees` body over an explicit window. */
export const payeeSpending = defineComputedReport({
  queries: {
    payeeActivity: payeeActivitySql,
    withoutPayee: withoutPayeeNetSpendingSql,
    spendingTotal: spendingTotalSql,
  },
  run: async (query, params: ReportingWindow): Promise<PayeeSpendingSnapshot> => {
    const args = bindWindow(params);
    const [activityResult, withoutResult, totalResult] = await Promise.all([
      query("payeeActivity", args),
      query("withoutPayee", args),
      query("spendingTotal", args),
    ]);
    const activity = payeeActivity.map(activityResult.rows, activityResult.columns);
    const withoutPayeeNetSpendingMinor = withoutPayeeNetSpending.map(withoutResult.rows, withoutResult.columns);
    const netSpendingMinor = spendingTotal.map(totalResult.rows, totalResult.columns);

    return {
      rows: spendingRows(activity),
      withoutPayeeNetSpendingMinor,
      netSpendingMinor,
    };
  },
  sampleParams: { currency: "EUR", startDate: "2026-09-01", endDateExclusive: "2026-10-01" },
});

function sumMonths(months: readonly PayeeHistoryMonth[]): { readonly total: PayeeSpendingTotal; readonly net: bigint } {
  const net = checkedSum(months.map((m) => m.netSpendingMinor));
  const count = checkedSum(months.map((m) => m.transactionCount));

  return {
    total: { netSpendingMinor: toInt(net), transactionCount: toInt(count) },
    net,
  };
}

/** Swift `PayeeSpendingReadService.payeeHistory`. */
export const payeeHistory = defineComputedReport({
  queries: {
    monthlyActivity: payeeMonthlyActivitySql,
    firstRecord: firstSpendingRecordDateSql,
  },
  run: async (query, params: PayeeHistoryParams): Promise<PayeeHistory> => {
    assertCurrencyCode(params.currency);
    const range = twelveMonthRange(params.endingMonth, params.today);
    const monthList = Array.from({ length: 12 }, (_, index) => addMonths(range.firstMonth, index));

    const [activityResult, firstRecordResult] = await Promise.all([
      query("monthlyActivity", [params.currency, params.payeeID, range.startDate, range.endDateExclusive]),
      query("firstRecord", [params.currency]),
    ]);
    const activity = payeeMonthlyActivity.map(activityResult.rows, activityResult.columns);
    const firstRecordDate = firstSpendingRecordDate.map(firstRecordResult.rows, firstRecordResult.columns);

    const byMonth = new Map(activity.map((row) => [row.month, row]));
    const firstRecordMonth = firstRecordDate === null ? null : firstRecordDate.slice(0, 7);
    const months: PayeeHistoryMonth[] = monthList.map((month) => {
      const row = byMonth.get(month.identifier);

      return {
        month: month.identifier,
        netSpendingMinor: row?.netSpendingMinor ?? 0,
        transactionCount: row?.transactionCount ?? 0,
        isCounted: firstRecordMonth !== null && month.identifier >= firstRecordMonth,
      };
    });

    const twelve = sumMonths(months);
    const ytd = sumMonths(months.filter((m) => m.month.startsWith(`${String(range.endingMonth.year).padStart(4, "0")}-`)));
    const last = months[months.length - 1];
    const selectedMonth: PayeeSpendingTotal =
      last === undefined
        ? { netSpendingMinor: 0, transactionCount: 0 }
        : { netSpendingMinor: last.netSpendingMinor, transactionCount: last.transactionCount };
    const counted = months.filter((m) => m.isCounted).length;

    return {
      startDate: range.startDate,
      endDateExclusive: range.endDateExclusive,
      endsInCurrentMonth: range.endsInCurrentMonth,
      months,
      selectedMonth,
      yearToDate: ytd.total,
      twelveMonths: twelve.total,
      firstRecordDate,
      averagePerMonthMinor: counted === 0 ? null : roundedAverage(twelve.net, counted),
    };
  },
  sampleParams: {
    payeeID: "1B676976-85C5-4E10-AD95-8673FF4B024F",
    currency: "EUR",
    endingMonth: "2026-09",
    today: "2026-12-09",
  },
});
