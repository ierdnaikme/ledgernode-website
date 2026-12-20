// Report ported from ledgernode Transactions/NetWorthHistoryService.swift: `history`. Two queries
// plus Swift's post-processing. The running sum is done in BigInt and must stay within signed
// 64-bit, as `addingReportingOverflow` on Int64 does.
import { columnIndexes, type Int, intColumn, optionalInt, textColumn } from "./columns";
import { ReportOverflowError } from "./errors";
import { netWorthDailyChangesSql, netWorthStartingBalanceSql } from "./netWorth";
import { defineComputedReport } from "./spec";
import { assertCurrencyCode, assertDateRange } from "./validate";

export interface NetWorthPoint {
  readonly localDate: string;
  readonly balanceMinor: Int;
}

const int64Min = -(2n ** 63n);
const int64Max = 2n ** 63n - 1n;

/** The `DbClient` convention: `number` within +/-2^53, `bigint` beyond. */
function toInt(value: bigint): Int {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

export interface NetWorthParams {
  readonly currency: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly includeArchived: boolean;
}

/** Swift `NetWorthHistoryService.history(currency:startDate:endDate:includeArchived:)`. */
export const netWorthHistory = defineComputedReport({
  queries: { startingBalance: netWorthStartingBalanceSql, dailyChanges: netWorthDailyChangesSql },
  run: async (query, params: NetWorthParams): Promise<readonly NetWorthPoint[]> => {
    // Swift `validate`, before any query.
    assertCurrencyCode(params.currency);
    assertDateRange(params.startDate, params.endDate);
    const archived = params.includeArchived ? 1 : 0;

    const starting = await query("startingBalance", [params.currency, archived, params.startDate]);
    const startRow = starting.rows[0];
    // Swift: `Int64.fetchOne(...) ?? 0`
    const startingBalance = startRow === undefined ? 0 : (optionalInt(startRow, 0, "starting_balance") ?? 0);

    const daily = await query("dailyChanges", [params.currency, archived, params.startDate, params.endDate]);
    const at = columnIndexes(daily.columns, ["local_date", "change_minor"]);

    let running = BigInt(startingBalance);
    const points: NetWorthPoint[] = [{ localDate: params.startDate, balanceMinor: toInt(running) }];
    for (const row of daily.rows) {
      running += BigInt(intColumn(row, at.change_minor, "change_minor"));
      if (running < int64Min || running > int64Max) {
        throw new ReportOverflowError();
      }
      points.push({ localDate: textColumn(row, at.local_date, "local_date"), balanceMinor: toInt(running) });
    }
    if (points[points.length - 1]?.localDate !== params.endDate) {
      points.push({ localDate: params.endDate, balanceMinor: toInt(running) });
    }

    return points;
  },
  sampleParams: { currency: "EUR", startDate: "2024-12-20", endDate: "2025-01-12", includeArchived: false },
});
