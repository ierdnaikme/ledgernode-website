import { describe, expect, it } from "../test/runner";
import { decimalString, formatCount, formatDate, formatDecimal, formatMoney, formatMonth, formatPercent, minorUnitExponent } from "./format";

// Chrome separates the number and the currency sign with U+00A0 (no-break space) in ro and de, and
// groups thousands with U+00A0 in ro and "." in de. Expected strings are written with escapes.
describe("formatMoney", () => {
  it("formats EUR in ro and de", () => {
    expect(formatMoney(123456, "EUR", "ro")).toBe("1.234,56 EUR");
    expect(formatMoney(123456, "EUR", "de")).toBe("1.234,56 €");
  });

  it("formats JPY, which has no minor units", () => {
    expect(formatMoney(123456, "JPY", "en")).toBe("¥123,456");
  });

  it("formats negative amounts and zero", () => {
    expect(formatMoney(-5, "EUR", "en")).toBe("-€0.05");
    expect(formatMoney(0, "EUR", "en")).toBe("€0.00");
  });

  it("uses the LedgerNode minor-unit table for three-digit currencies", () => {
    expect(formatMoney(1234, "KWD", "en")).toBe("KWD 1.234");
    expect(formatMoney(1234, "IQD", "en")).toBe("IQD 1.234");
    expect(minorUnitExponent("CLF")).toBe(4);
    expect(minorUnitExponent("USD")).toBe(2);
    expect(minorUnitExponent("VND")).toBe(0);
  });

  it("is exact beyond 2^53", () => {
    expect(formatMoney(2n ** 53n + 1n, "USD", "en")).toBe("$90,071,992,547,409.93");
    expect(formatMoney(-(2n ** 63n), "USD", "en")).toBe("-$92,233,720,368,547,758.08");
  });

  it("rejects fractional and unsafe numbers and bad currencies", () => {
    expect(() => formatMoney(1.5, "EUR", "en")).toThrow("safe integer");
    expect(() => formatMoney(2 ** 53, "EUR", "en")).toThrow("safe integer");
    expect(() => formatMoney(NaN, "EUR", "en")).toThrow("safe integer");
    expect(() => formatMoney(1, "eur", "en")).toThrow("invalid currency");
    expect(() => formatMoney(1, "EURO", "en")).toThrow("invalid currency");
  });

  it("builds exact decimal strings", () => {
    expect(decimalString(5, 2)).toBe("0.05");
    expect(decimalString(-123456, 2)).toBe("-1234.56");
    expect(decimalString(7, 0)).toBe("7");
    expect(decimalString(12, 4)).toBe("0.0012");
  });
});

describe("formatCount", () => {
  it("groups digits", () => {
    expect(formatCount(1234567, "en")).toBe("1,234,567");
    expect(formatCount(1234567, "de")).toBe("1.234.567");
  });
});

describe("formatDecimal", () => {
  it("fixes the fraction digits and groups", () => {
    expect(formatDecimal(31.46, 1, "en")).toBe("31.5");
    expect(formatDecimal(0.04, 1, "en")).toBe("0.0");
    expect(formatDecimal(1234.5, 1, "de")).toBe("1.234,5");
  });

  it("rejects a value that is not finite", () => {
    expect(() => formatDecimal(Number.NaN, 1, "en")).toThrow("finite");
  });
});

describe("formatPercent", () => {
  it("formats fractions as whole percents", () => {
    expect(formatPercent(0, "en")).toBe("0%");
    expect(formatPercent(0.18, "en")).toBe("18%");
    expect(formatPercent(0.186, "en")).toBe("19%");
    expect(formatPercent(1, "en")).toBe("100%");
  });

  it("rejects non-finite input", () => {
    expect(() => formatPercent(Number.NaN, "en")).toThrow("finite");
    expect(() => formatPercent(Number.POSITIVE_INFINITY, "en")).toThrow("finite");
  });
});

describe("dates", () => {
  it("formats an ISO date in ro", () => {
    expect(formatDate("2026-03-01", "ro")).toBe("1 mar. 2026");
    expect(formatDate("2026-03-01", "en", "long")).toBe("March 1, 2026");
  });

  it("never shifts the day with the local timezone", () => {
    // 2026-03-01 is midnight UTC; in a timezone west of UTC a local formatter would show Feb 28.
    for (const day of ["2026-03-01", "2026-12-31", "2027-01-01"]) {
      const text = formatDate(day, "en", "short");
      const expectedDay = String(Number(day.slice(8)));
      expect(text.split("/")[1]).toBe(expectedDay);
    }
  });

  it("formats months", () => {
    expect(formatMonth("2026-03", "en")).toBe("Mar 2026");
  });

  it("rejects malformed input", () => {
    expect(() => formatDate("2026-3-1", "en")).toThrow("invalid date");
    expect(() => formatDate("2026-02-30", "en")).toThrow("invalid date");
    expect(() => formatDate("2026-03-01T00:00:00Z", "en")).toThrow("invalid date");
    expect(() => formatMonth("2026-13", "en")).toThrow("invalid date");
    expect(() => formatMonth("2026", "en")).toThrow("invalid month");
  });
});
