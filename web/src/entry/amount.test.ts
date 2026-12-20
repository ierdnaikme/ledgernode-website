import { describe, expect, it } from "../test/runner";
import { entryAmount, minorUnits } from "./amount";

// [typed, currency, what the phone gives ("invalid" where it throws)]. The third column was written
// once by Swift on 2026-11-10, from LocalSetupMoneyFormatter itself: the enum (lines 3-202 of
// Sources/LedgerNodeCore/Setup/LocalSetupFormatting.swift in ledgernode 03b71aaa), its
// LocalSetupDecimalFormatterCache and private String extension, copied unchanged into one file
// with three stubs (ParserValueValidation.isCurrencyCode, LocalSetupError,
// TransactionCommandConversionError) and a loop printing these rows:
//   swiftc -O xcheck.swift -o xcheck && ./xcheck
const table: readonly (readonly [string, string, string])[] = [
  ["12", "EUR", "1200"],
  ["12.5", "EUR", "1250"],
  ["12,50", "EUR", "1250"],
  ["1.234,56", "EUR", "123456"],
  ["1,234.56", "EUR", "123456"],
  ["1.234", "EUR", "123400"],
  ["1,234", "EUR", "123400"],
  ["1.234.567", "EUR", "123456700"],
  ["1,234,567", "EUR", "123456700"],
  ["12.345", "EUR", "1234500"],
  ["0.01", "EUR", "1"],
  ["0,001", "EUR", "100"],
  [".5", "EUR", "invalid"],
  ["5.", "EUR", "500"],
  ["  7.25  ", "EUR", "725"],
  ["1 234,56", "EUR", "123456"],
  ["1 234,56", "EUR", "123456"],
  ["1 234,56", "EUR", "123456"],
  ["1'234.50", "CHF", "123450"],
  ["1’234.50", "CHF", "123450"],
  ["-3.10", "EUR", "-310"],
  ["abc", "EUR", "invalid"],
  ["", "EUR", "invalid"],
  ["12a", "EUR", "invalid"],
  ["1.2.3,4", "EUR", "12340"],
  ["1e3", "EUR", "invalid"],
  ["+5", "EUR", "invalid"],
  ["١٢", "EUR", "invalid"],
  ["1000", "JPY", "1000"],
  ["1.000", "JPY", "1000"],
  ["1,5", "JPY", "invalid"],
  ["1.5", "JPY", "invalid"],
  ["12.345", "BHD", "12345"],
  ["12,3456", "BHD", "invalid"],
  ["1.234", "BHD", "1234"],
  ["1.2345", "CLF", "12345"],
  ["92233720368547758.07", "EUR", "9223372036854775807"],
  ["92233720368547758.08", "EUR", "invalid"],
  ["90071992547409.91", "EUR", "9007199254740991"],
  ["0", "EUR", "0"],
  ["00012.30", "EUR", "1230"],
  ["12.", "JPY", "12"],
];

describe("minorUnits: the phone's amount rules", () => {
  it("gives exactly what LocalSetupMoneyFormatter.minorUnits gives", () => {
    for (const [typed, currency, want] of table) {
      const got = minorUnits(typed, currency);
      const text = got === null ? "invalid" : got.toString();
      if (text !== want) {
        throw new Error(`${JSON.stringify(typed)} ${currency}: ${text}, want ${want}`);
      }
    }
  });

  it("throws for a text that is not a currency code", () => {
    expect(() => minorUnits("1", "eur")).toThrow();
  });
});

describe("entryAmount", () => {
  it("takes 1 to 2^53 - 1 minor units", () => {
    expect(entryAmount("12,50", "EUR")).toBe(1250);
    expect(entryAmount("0.01", "EUR")).toBe(1);
    expect(entryAmount("90071992547409.91", "EUR")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("refuses zero, negative, too large and unreadable amounts", () => {
    expect(entryAmount("0", "EUR")).toBe(null);
    expect(entryAmount("-1", "EUR")).toBe(null);
    expect(entryAmount("90071992547409.92", "EUR")).toBe(null);
    expect(entryAmount("1.5", "JPY")).toBe(null);
    expect(entryAmount("", "EUR")).toBe(null);
  });
});
