// What a purchase cost per liter, kilogram or piece, and which purchases of a product can be compared
// with each other. Prices are kept as exact fractions and rounded only to be shown, as on the phone.
import type { Int } from "../reports/columns";

/** The mirror's units, in the order that settles a tie between them (the phone's order). */
export const quantityUnits = ["g", "ml", "piece"] as const;

export type QuantityUnit = (typeof quantityUnits)[number];

/** What a whole receipt line bought, as the phone worked it out. */
export interface Quantity {
  readonly amount: Int;
  readonly unit: QuantityUnit;
}

/** Money for a quantity. Without a unit, `amount` counts receipt lines, so it is a price per line. */
export interface Price {
  readonly netMinor: bigint;
  /** Above 0. */
  readonly amount: bigint;
  readonly unit: QuantityUnit | null;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isQuantityUnit(value: string): value is QuantityUnit {
  return (quantityUnits as readonly string[]).includes(value);
}

/** How much of the unit a price is said for: a liter, a kilogram, one piece or one line. */
function perAmount(unit: QuantityUnit | null): bigint {
  return unit === "ml" || unit === "g" ? 1000n : 1n;
}

/** The price per liter, kilogram, piece or line in minor units, rounded half up. */
export function priceMinor(price: Price): bigint {
  return (price.netMinor * perAmount(price.unit) * 2n + price.amount) / (price.amount * 2n);
}

/** The same without rounding, as a number for a chart. Never for a figure. */
export function chartPrice(price: Price): number {
  return (Number(price.netMinor) * Number(perAmount(price.unit))) / Number(price.amount);
}

/** Below 0 when `a` is the lower price, above 0 when it is the higher one. Exact, for one unit. */
export function comparePrices(a: Price, b: Price): number {
  const left = a.netMinor * b.amount;
  const right = b.netMinor * a.amount;

  return left === right ? 0 : left < right ? -1 : 1;
}

/** Whether both prices are shown as the same amount. */
export function looksEqual(a: Price, b: Price): boolean {
  return priceMinor(a) === priceMinor(b);
}

/**
 * Two whole numbers that stand to each other exactly as the prices `last` and `first` do, for
 * `changeOf` and `ChangeChip`: a/b against c/d is the same as a·d against c·b.
 */
export function priceMove(first: Price, last: Price): { readonly current: bigint; readonly previous: bigint } {
  return { current: last.netMinor * first.amount, previous: first.netMinor * last.amount };
}

/** What `comparedPurchases` needs to know about a purchase. */
export interface PricedPurchase {
  readonly normalizedKey: string;
  readonly date: string;
  readonly netMinor: Int;
  /** Null when the phone does not know it, and for a mirror below 1.5. */
  readonly quantity: Quantity | null;
}

/** What one purchase cost, per unit where its quantity is known, else for the line. */
export function unitPriceOf(purchase: PricedPurchase): Price | null {
  const { quantity } = purchase;

  return quantity === null ? null : { netMinor: BigInt(purchase.netMinor), amount: BigInt(quantity.amount), unit: quantity.unit };
}

/** The purchases of a product whose prices can be compared, in the order they were given. */
export interface Compared<P extends PricedPurchase> {
  /** Null when whole lines are compared. */
  readonly unit: QuantityUnit | null;
  readonly purchases: readonly P[];
}

interface Group<P> {
  readonly purchases: P[];
  netMinor: bigint;
}

function groupBy<K, P extends PricedPurchase>(purchases: readonly P[], keyOf: (purchase: P) => K): Map<K, Group<P>> {
  const groups = new Map<K, Group<P>>();
  for (const purchase of purchases) {
    const key = keyOf(purchase);
    const group = groups.get(key) ?? { purchases: [], netMinor: 0n };
    group.purchases.push(purchase);
    group.netMinor += BigInt(purchase.netMinor);
    groups.set(key, group);
  }

  return groups;
}

/**
 * The purchases (oldest first) whose prices can be compared: those with a known quantity, in the unit
 * that cost the most. When no quantity is known, the lines with the printed text that cost the most,
 * because two texts can be two pack sizes. A tie goes to the text bought last, then to the first key.
 */
export function comparedPurchases<P extends PricedPurchase>(purchases: readonly P[]): Compared<P> {
  const byUnit = groupBy(
    purchases.filter((purchase) => purchase.quantity !== null),
    (purchase) => purchase.quantity?.unit ?? null,
  );
  let unit: QuantityUnit | null = null;
  for (const candidate of quantityUnits) {
    const group = byUnit.get(candidate);
    if (group !== undefined && (unit === null || group.netMinor > (byUnit.get(unit)?.netMinor ?? 0n))) {
      unit = candidate;
    }
  }
  if (unit !== null) {
    return { unit, purchases: byUnit.get(unit)?.purchases ?? [] };
  }
  const texts = [...groupBy(purchases, (purchase) => purchase.normalizedKey)].map(([key, group]) => ({
    ...group,
    key,
    lastDate: group.purchases[group.purchases.length - 1]?.date ?? "",
  }));
  texts.sort((a, b) =>
    a.netMinor !== b.netMinor ? (a.netMinor > b.netMinor ? -1 : 1) : compareCodeUnits(b.lastDate, a.lastDate) || compareCodeUnits(a.key, b.key),
  );

  return { unit: null, purchases: texts[0]?.purchases ?? [] };
}

/** The price of one of the compared purchases. */
export function comparedPrice(purchase: PricedPurchase, unit: QuantityUnit | null): Price {
  const price = unit === null ? null : unitPriceOf(purchase);

  return price ?? { netMinor: BigInt(purchase.netMinor), amount: 1n, unit: null };
}

/** All the money for all the quantity, not the average of the prices. Null without purchases. */
export function averagePriceOf(compared: Compared<PricedPurchase>): Price | null {
  if (compared.purchases.length === 0) {
    return null;
  }
  const prices = compared.purchases.map((purchase) => comparedPrice(purchase, compared.unit));

  return {
    netMinor: prices.reduce((sum, price) => sum + price.netMinor, 0n),
    amount: prices.reduce((sum, price) => sum + price.amount, 0n),
    unit: compared.unit,
  };
}
