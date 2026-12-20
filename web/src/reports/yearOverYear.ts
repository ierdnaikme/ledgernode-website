// Computed report ported from ledgernode:
// - Sources/LedgerNodeCore/Reports/ReportsYearOverYearReadService.swift (`snapshot`, `rowOrder`)
import type { Int } from "./columns";
import { ReportOverflowError } from "./errors";
import { firstSpendingRecordDateSql, yearOverYearCategoryActivitySql } from "./payeeQueries";
import {
  firstSpendingRecordDate,
  type YearOverYearCategoryActivity,
  yearOverYearCategoryActivity,
} from "./payeeReports";
import { checkedSum, compareCaseInsensitive, compareCodeUnits } from "./payeeSpending";
import { lastYearWindow, type ReportingDateWindow, reportingPeriod } from "./reportingMonth";
import { defineComputedReport } from "./spec";
import { int64Max, int64Min, toInt } from "./trend";
import { assertCurrencyCode } from "./validate";

export interface YearOverYearParams {
  readonly month: string;
  readonly currency: string;
  readonly today: string;
}

export interface YearOverYearAmounts {
  readonly thisPeriodMinor: Int;
  readonly lastPeriodMinor: Int;
  readonly changeMinor: Int;
}

export interface YearOverYearRow extends YearOverYearCategoryActivity {
  readonly changeMinor: Int;
}

export interface YearOverYearSnapshot {
  readonly thisPeriod: ReportingDateWindow;
  readonly lastPeriod: ReportingDateWindow;
  readonly comparesSameDays: boolean;
  readonly total: YearOverYearAmounts;
  readonly rows: readonly YearOverYearRow[];
  readonly firstRecordDate: string | null;
  readonly isLastPeriodIncomplete: boolean;
  readonly lastPeriodHasSpending: boolean;
}

function checkedDiff(thisPeriod: bigint, lastPeriod: bigint): bigint {
  const diff = thisPeriod - lastPeriod;
  if (diff < int64Min || diff > int64Max) {
    throw new ReportOverflowError();
  }

  return diff;
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function compareYearOverYearRows(lhs: YearOverYearRow, rhs: YearOverYearRow): number {
  const leftChange = absBigInt(BigInt(lhs.changeMinor));
  const rightChange = absBigInt(BigInt(rhs.changeMinor));
  if (leftChange !== rightChange) {
    return leftChange > rightChange ? -1 : 1;
  }
  const leftThis = BigInt(lhs.thisPeriodMinor);
  const rightThis = BigInt(rhs.thisPeriodMinor);
  if (leftThis !== rightThis) {
    return leftThis > rightThis ? -1 : 1;
  }
  const byName = compareCaseInsensitive(lhs.name, rhs.name);
  if (byName !== 0) {
    return byName;
  }

  return compareCodeUnits(lhs.categoryID, rhs.categoryID);
}

/** Swift `ReportsYearOverYearReadService.snapshot`. */
export const yearOverYear = defineComputedReport({
  queries: {
    categoryActivity: yearOverYearCategoryActivitySql,
    firstRecord: firstSpendingRecordDateSql,
  },
  run: async (query, params: YearOverYearParams): Promise<YearOverYearSnapshot> => {
    assertCurrencyCode(params.currency);
    const period = reportingPeriod(params.month, params.today);
    const thisPeriod: ReportingDateWindow = {
      month: period.month.identifier,
      startDate: period.startDate,
      endDateExclusive: period.endDateExclusive,
      elapsedDays: period.elapsedDays,
    };
    const lastPeriod = lastYearWindow(period);

    const [activityResult, firstRecordResult] = await Promise.all([
      query("categoryActivity", [
        thisPeriod.startDate,
        thisPeriod.endDateExclusive,
        lastPeriod.startDate,
        lastPeriod.endDateExclusive,
        params.currency,
        thisPeriod.startDate,
        thisPeriod.endDateExclusive,
        lastPeriod.startDate,
        lastPeriod.endDateExclusive,
      ]),
      query("firstRecord", [params.currency]),
    ]);
    const activity = yearOverYearCategoryActivity.map(activityResult.rows, activityResult.columns);
    const firstRecordDate = firstSpendingRecordDate.map(firstRecordResult.rows, firstRecordResult.columns);

    const totalThis = checkedSum(activity.map((r) => r.thisPeriodMinor));
    const totalLast = checkedSum(activity.map((r) => r.lastPeriodMinor));
    const totalChange = checkedDiff(totalThis, totalLast);

    const rows: YearOverYearRow[] = activity
      .filter((r) => BigInt(r.thisPeriodMinor) !== 0n || BigInt(r.lastPeriodMinor) !== 0n)
      .map((r) => ({
        ...r,
        changeMinor: toInt(checkedDiff(BigInt(r.thisPeriodMinor), BigInt(r.lastPeriodMinor))),
      }))
      .sort(compareYearOverYearRows);

    return {
      thisPeriod,
      lastPeriod,
      comparesSameDays: period.isCurrentMonth,
      total: {
        thisPeriodMinor: toInt(totalThis),
        lastPeriodMinor: toInt(totalLast),
        changeMinor: toInt(totalChange),
      },
      rows,
      firstRecordDate,
      isLastPeriodIncomplete: firstRecordDate !== null && firstRecordDate > lastPeriod.startDate,
      lastPeriodHasSpending: rows.some((r) => BigInt(r.lastPeriodMinor) !== 0n),
    };
  },
  sampleParams: { month: "2026-09", currency: "EUR", today: "2026-12-09" },
});
