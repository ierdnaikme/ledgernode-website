import { describe, expect, it } from "../test/runner";
import { changeOf } from "./Figures";
import { averagePriceOf, comparedPrice, comparedPurchases, comparePrices, looksEqual, type Price, priceMinor, priceMove, type PricedPurchase, type QuantityUnit } from "./productPrices";

const price = (netMinor: number, amount: number, unit: QuantityUnit | null): Price => ({ netMinor: BigInt(netMinor), amount: BigInt(amount), unit });

/** A purchase of `text` for `netMinor`, of a known quantity or not. */
const bought = (text: string, date: string, netMinor: number, amount?: number, unit: QuantityUnit = "ml"): PricedPurchase => ({
  normalizedKey: text,
  date,
  netMinor,
  quantity: amount === undefined ? null : { amount, unit },
});

describe("unit prices", () => {
  it("are per liter, kilogram, piece or line, rounded half up", () => {
    expect(priceMinor(price(390, 9000, "ml"))).toBe(43n); // €3.90 for 9 L is 43.33 cents
    expect(priceMinor(price(1, 2000, "ml"))).toBe(1n); // exactly half a cent
    expect(priceMinor(price(449, 752, "g"))).toBe(597n); // 597.07
    expect(priceMinor(price(100, 3, "piece"))).toBe(33n);
    expect(priceMinor(price(450, 1, null))).toBe(450n);
    expect(priceMinor(price(0, 500, "g"))).toBe(0n);
  });

  it("are compared exactly, also where they are shown as the same amount", () => {
    const sixPack = price(390, 9000, "ml");
    const twelve = price(779, 18000, "ml");
    expect(looksEqual(sixPack, twelve)).toBe(true);
    expect(comparePrices(sixPack, twelve)).toBe(1);
    expect(comparePrices(twelve, sixPack)).toBe(-1);
    expect(comparePrices(sixPack, price(780, 18000, "ml"))).toBe(0);
    // Far above 2^53: nothing is rounded on the way.
    const large = Number.MAX_SAFE_INTEGER;
    expect(comparePrices(price(large, large - 1, "g"), price(large - 1, large - 2, "g"))).toBe(-1);
  });

  it("move by the exact fraction, not by the rounded amounts", () => {
    // 14.4 to 15.1 cents per liter is 4.86%, "as usual"; the rounded 14 and 15 cents would be 7%.
    const { current, previous } = priceMove(price(144, 10000, "ml"), price(151, 10000, "ml"));
    expect(changeOf(current, previous)).toEqual({ kind: "usual", fraction: 0.0486 });
    const dearer = priceMove(price(390, 9000, "ml"), price(75, 1500, "ml"));
    expect(changeOf(dearer.current, dearer.previous)).toEqual({ kind: "up", fraction: 0.1538 });
  });
});

describe("the purchases that can be compared", () => {
  it("are those with a known quantity, whatever their text", () => {
    const pack = bought("rosport blue pet 6x1", "2026-09-01", 390, 9000);
    const bottle = bought('rosport blue "l"', "2026-09-08", 75, 1500);
    const unknown = bought("rosport blue", "2026-09-10", 1200);
    const compared = comparedPurchases([pack, bottle, unknown]);
    expect(compared).toEqual({ unit: "ml", purchases: [pack, bottle] });
    // All the money for all the quantity: 465 for 10.5 L, not the average of 43 and 50 cents.
    expect(priceMinor(averagePriceOf(compared)!)).toBe(44n);
  });

  it("are those of the unit that cost the most, then of g, ml and piece in this order", () => {
    const [kilo, liter, piece] = [bought("a", "2026-09-01", 300, 1000, "g"), bought("a", "2026-09-02", 300, 1000, "ml"), bought("a", "2026-09-03", 300, 2, "piece")];
    expect(comparedPurchases([piece, liter, kilo]).unit).toBe("g");
    expect(comparedPurchases([piece, liter]).unit).toBe("ml");
    expect(comparedPurchases([kilo, liter, piece, bought("a", "2026-09-04", 1, 1, "piece")])).toEqual({ unit: "piece", purchases: [piece, bought("a", "2026-09-04", 1, 1, "piece")] });
  });

  it("are the lines with the text that cost the most when no quantity is known", () => {
    const usual = [bought("blue 6x1", "2026-08-01", 390), bought("blue 6x1", "2026-09-01", 420)];
    const elsewhere = bought("blue l", "2026-10-01", 75);
    const compared = comparedPurchases([...usual, elsewhere]);
    expect(compared).toEqual({ unit: null, purchases: usual });
    expect(comparedPrice(usual[1]!, compared.unit)).toEqual({ netMinor: 420n, amount: 1n, unit: null });
    expect(priceMinor(averagePriceOf(compared)!)).toBe(405n);
  });

  it("settle a tie between texts by the latest purchase, then by the text", () => {
    const [older, newer] = [bought("a", "2026-08-01", 200), bought("b", "2026-08-02", 200)];
    expect(comparedPurchases([older, newer]).purchases).toEqual([newer]);
    const sameDay = [bought("d", "2026-08-01", 200), bought("c", "2026-08-01", 200)];
    expect(comparedPurchases(sameDay).purchases[0]?.normalizedKey).toBe("c");
  });

  it("count a free purchase, and are none without purchases", () => {
    const compared = comparedPurchases([bought("a", "2026-08-01", 0, 1000), bought("a", "2026-08-02", 300, 1000)]);
    expect(compared.purchases.length).toBe(2);
    expect(priceMinor(averagePriceOf(compared)!)).toBe(150n);
    expect(comparedPurchases([])).toEqual({ unit: null, purchases: [] });
    expect(averagePriceOf(comparedPurchases([]))).toBe(null);
  });
});
