import vectors from "../../../spec/vectors/currency-exponents-v1.json";
import { describe, expect, it } from "../test/runner";
import { minorUnitExponent } from "./exponents";

describe("currency exponents", () => {
  it("gives every listed code its exponent", () => {
    expect(vectors.cases.length >= 30).toBe(true);
    for (const c of vectors.cases) {
      if (minorUnitExponent(c.currency) !== c.exponent) {
        throw new Error(`${c.currency}: ${minorUnitExponent(c.currency)}, want ${c.exponent}`);
      }
    }
  });

  it("covers the whole table: 17 codes at 0, 7 at 3, CLF at 4", () => {
    const by = (exponent: number): number => vectors.cases.filter((c) => c.exponent === exponent).length;
    expect(by(0)).toBe(17);
    expect(by(3)).toBe(7);
    expect(by(4)).toBe(1);
    expect(by(2) >= 5).toBe(true);
  });

  it("refuses every text that is not a currency code", () => {
    expect(vectors.invalid.length >= 7).toBe(true);
    for (const text of vectors.invalid) {
      expect(() => minorUnitExponent(text)).toThrow();
    }
  });
});
