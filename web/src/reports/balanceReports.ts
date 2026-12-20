// Reports ported from ledgernode Transactions/LedgerQueryService.swift: accountBalances and
// accountMonthlyStats. Row mapping is Swift's, with the same guards.
import { ColumnError, columnIndexes, type Int, intColumn, textColumn } from "./columns";
import { accountBalancesSql, accountMonthlyStatsSql } from "./ledgerQueries";
import { defineReport } from "./spec";
import { assertDateRange } from "./validate";

/** `ParserAccountType` raw values, which are also the `user_accounts.type` CHECK constraint. */
export const accountTypes = ["checking", "cash", "savings", "credit_card", "other", "loan", "property"] as const;
export type AccountType = (typeof accountTypes)[number];

export interface AccountBalance {
  readonly id: string;
  readonly name: string;
  readonly type: AccountType;
  readonly currency: string;
  readonly balanceMinor: Int;
}

function accountType(raw: string): AccountType {
  const found = accountTypes.find((type) => type === raw);
  if (found === undefined) {
    // Swift: LedgerQueryError.invalidAccountType
    throw new ColumnError(`invalid account type: ${raw}`);
  }

  return found;
}

/** Swift `accountBalances(includeArchived:)`, rows in Swift's order (name, case-insensitive). */
export const accountBalances = defineReport({
  sql: accountBalancesSql,
  bind: (params: { readonly includeArchived: boolean }) => [params.includeArchived ? 1 : 0],
  map: (rows, columns): readonly AccountBalance[] => {
    const at = columnIndexes(columns, ["id", "name", "type", "currency", "balance_minor"]);

    return rows.map((row) => ({
      id: textColumn(row, at.id, "id"),
      name: textColumn(row, at.name, "name"),
      type: accountType(textColumn(row, at.type, "type")),
      currency: textColumn(row, at.currency, "currency"),
      balanceMinor: intColumn(row, at.balance_minor, "balance_minor"),
    }));
  },
  sampleParams: { includeArchived: false },
});

export interface AccountMonthlyStats {
  readonly incomeMinor: Int;
  readonly spendingMinor: Int;
  readonly chargeMinor: Int;
  readonly paymentMinor: Int;
}

/**
 * Swift `accountMonthlyStats(accountID:monthStart:monthEndExclusive:)`. Both dates must be valid
 * `YYYY-MM-DD` with `monthStart < monthEndExclusive` (checked in `bind`, before any query). No row
 * (unknown account) gives zeros, like Swift's `.zero`.
 */
export const accountMonthlyStats = defineReport({
  sql: accountMonthlyStatsSql,
  bind: (params: { readonly accountId: string; readonly monthStart: string; readonly monthEndExclusive: string }) => {
    assertDateRange(params.monthStart, params.monthEndExclusive);

    return [params.monthStart, params.monthEndExclusive, params.accountId];
  },
  map: (rows, columns): AccountMonthlyStats => {
    const row = rows[0];
    if (row === undefined) {
      return { incomeMinor: 0, spendingMinor: 0, chargeMinor: 0, paymentMinor: 0 };
    }
    const at = columnIndexes(columns, ["income_minor", "spending_minor", "charge_minor", "payment_minor"]);

    return {
      incomeMinor: intColumn(row, at.income_minor, "income_minor"),
      spendingMinor: intColumn(row, at.spending_minor, "spending_minor"),
      chargeMinor: intColumn(row, at.charge_minor, "charge_minor"),
      paymentMinor: intColumn(row, at.payment_minor, "payment_minor"),
    };
  },
  // The fixture's current account, December 2025 (the month with the refund).
  sampleParams: {
    accountId: "2C2DEB60-E7D6-463C-B86F-BA9013B566A2",
    monthStart: "2025-12-01",
    monthEndExclusive: "2026-01-01",
  },
});
