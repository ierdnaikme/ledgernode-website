// Errors thrown by reports before or after querying. Mirrors the Swift LedgerQueryError cases that
// the ported reports can raise.

/** A parameter was rejected before any query ran (Swift: LedgerQueryError / ReportingPeriodError). */
export class ReportParamError extends Error {
  readonly code:
    | "invalidCurrency"
    | "invalidDateRange"
    | "invalidLimit"
    | "invalidMonth"
    | "invalidToday"
    | "futureMonth"
    | "dateArithmeticOverflow";

  constructor(code: ReportParamError["code"], message: string) {
    super(message);
    this.name = "ReportParamError";
    this.code = code;
  }
}

/** A running sum left the signed 64-bit range (Swift: arithmeticOverflow). */
export class ReportOverflowError extends Error {
  constructor() {
    super("arithmetic overflow: a running balance left the signed 64-bit range");
    this.name = "ReportOverflowError";
  }
}
