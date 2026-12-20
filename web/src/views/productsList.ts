// The Products list and its purchases: the website's own queries over the
// receipt tables, run through the report client as `review/duplicateTwins.ts` does. Nothing here is
// in `registry.ts` or `spec/`.
//
// A purchase is one receipt line. Its date is the receipt's date, or its transaction's date when the
// receipt has none, as `topProducts` dates it; its store is the transaction's payee. A product is the
// lines that share a `normalized_key`, named as `topProducts` names it: the product memory's display
// text, else the description of its latest line in the window.
import { productToken } from "../app/route";
import { ledgerFold } from "../db/fold";
import { columnIndexes, type Int, intColumn, optionalText, textColumn } from "../reports/columns";
import { checkedSum, roundedAverage } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { assertCurrencyCode } from "../reports/validate";
import { changeOf, type Change } from "./Figures";

export interface ProductPurchase {
  readonly lineID: string;
  readonly normalizedKey: string;
  readonly description: string;
  /** `YYYY-MM-DD`: the receipt's date, else its transaction's. */
  readonly date: string;
  readonly receiptID: string;
  readonly transactionID: string;
  /** The transaction's payee: the store. Null when the transaction has no payee. */
  readonly storeID: string | null;
  readonly storeName: string | null;
  readonly grossMinor: Int;
  readonly discountMinor: Int;
  /** What was paid for the line: gross minus discount. */
  readonly netMinor: Int;
  /** The line's category name (receipt lines always have one; null only if it is missing). */
  readonly categoryName: string | null;
}

export interface ProductSummary {
  readonly normalizedKey: string;
  /** The address names a product by this token, never by its name (RD1, T14). */
  readonly token: string;
  readonly label: string;
  /** How many receipt lines in the window. */
  readonly timesBought: number;
  readonly totalNetMinor: bigint;
  /** The first and last purchase in the window (by date, then line id), and what each cost. */
  readonly firstDate: string;
  readonly firstPriceMinor: bigint;
  readonly lastDate: string;
  readonly lastPriceMinor: bigint;
}

export interface DateWindow {
  readonly startDate: string;
  readonly endDateExclusive: string;
}

const purchasesSql = (oneProduct: boolean): string => `
SELECT l.id AS line_id,
       l.normalized_key AS normalized_key,
       l.description AS description,
       COALESCE(r.receipt_date, t.transaction_date) AS line_date,
       r.id AS receipt_id,
       t.id AS transaction_id,
       p.id AS store_id,
       p.name AS store_name,
       l.gross_minor AS gross_minor,
       l.discount_minor AS discount_minor,
       l.net_minor AS net_minor,
       c.name AS category_name
FROM receipt_lines l
JOIN receipts r ON r.id = l.receipt_id
JOIN transactions t ON t.id = r.transaction_id
LEFT JOIN payees p ON p.id = t.payee_id
LEFT JOIN categories c ON c.id = l.category_id
WHERE r.currency = ?
    AND COALESCE(r.receipt_date, t.transaction_date) >= ?
    AND COALESCE(r.receipt_date, t.transaction_date) < ?${oneProduct ? "\n    AND l.normalized_key = ?" : ""}
ORDER BY line_date, l.id`;

const memoriesSql = "SELECT normalized_key, display_text FROM receipt_product_memories";

/**
 * Every purchase in the currency and window, oldest first (by date, then line id); with
 * `normalizedKey`, only that product's.
 */
export async function loadPurchases(client: ReportClient, currency: string, window: DateWindow, normalizedKey?: string): Promise<readonly ProductPurchase[]> {
  assertCurrencyCode(currency);
  const params = [currency, window.startDate, window.endDateExclusive, ...(normalizedKey === undefined ? [] : [normalizedKey])];
  const { columns, rows } = await client.query(purchasesSql(normalizedKey !== undefined), params);
  const at = columnIndexes(columns, [
    "line_id",
    "normalized_key",
    "description",
    "line_date",
    "receipt_id",
    "transaction_id",
    "store_id",
    "store_name",
    "gross_minor",
    "discount_minor",
    "net_minor",
    "category_name",
  ]);

  return rows.map((row) => ({
    lineID: textColumn(row, at.line_id, "line_id"),
    normalizedKey: textColumn(row, at.normalized_key, "normalized_key"),
    description: textColumn(row, at.description, "description"),
    date: textColumn(row, at.line_date, "line_date"),
    receiptID: textColumn(row, at.receipt_id, "receipt_id"),
    transactionID: textColumn(row, at.transaction_id, "transaction_id"),
    storeID: optionalText(row, at.store_id, "store_id"),
    storeName: optionalText(row, at.store_name, "store_name"),
    grossMinor: intColumn(row, at.gross_minor, "gross_minor"),
    discountMinor: intColumn(row, at.discount_minor, "discount_minor"),
    netMinor: intColumn(row, at.net_minor, "net_minor"),
    categoryName: optionalText(row, at.category_name, "category_name"),
  }));
}

/** The product memories' display text by key. */
export async function loadProductNames(client: ReportClient): Promise<ReadonlyMap<string, string>> {
  const { columns, rows } = await client.query(memoriesSql, []);
  const at = columnIndexes(columns, ["normalized_key", "display_text"]);

  return new Map(rows.map((row) => [textColumn(row, at.normalized_key, "normalized_key"), textColumn(row, at.display_text, "display_text")]));
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Groups purchases (oldest first, as `loadPurchases` returns them) into products, ordered as
 * `topProducts` orders them: total descending, then label, then key.
 */
export function summarizeProducts(purchases: readonly ProductPurchase[], names: ReadonlyMap<string, string>): readonly ProductSummary[] {
  const byKey = new Map<string, ProductPurchase[]>();
  for (const purchase of purchases) {
    const lines = byKey.get(purchase.normalizedKey) ?? [];
    lines.push(purchase);
    byKey.set(purchase.normalizedKey, lines);
  }
  const products: ProductSummary[] = [];
  for (const [normalizedKey, lines] of byKey) {
    const first = lines[0];
    const last = lines[lines.length - 1];
    if (first === undefined || last === undefined) {
      continue;
    }
    products.push({
      normalizedKey,
      token: productToken(normalizedKey),
      label: names.get(normalizedKey) ?? last.description,
      timesBought: lines.length,
      totalNetMinor: checkedSum(lines.map((line) => line.netMinor)),
      firstDate: first.date,
      firstPriceMinor: BigInt(first.netMinor),
      lastDate: last.date,
      lastPriceMinor: BigInt(last.netMinor),
    });
  }

  return products.sort(
    (a, b) =>
      (a.totalNetMinor === b.totalNetMinor ? 0 : a.totalNetMinor > b.totalNetMinor ? -1 : 1) ||
      compareCodeUnits(a.label, b.label) ||
      compareCodeUnits(a.normalizedKey, b.normalizedKey),
  );
}

export interface ProductsList {
  readonly products: readonly ProductSummary[];
  readonly purchases: readonly ProductPurchase[];
  /** The net of every purchase in the window. */
  readonly totalNetMinor: bigint;
  /** What the discounts took off every purchase in the window. */
  readonly discountMinor: bigint;
  /** The product memories' display text by key, to summarize a subset of the purchases again. */
  readonly names: ReadonlyMap<string, string>;
}

/** Products, totals and discounts of `purchases`. */
export function productsListOf(purchases: readonly ProductPurchase[], names: ReadonlyMap<string, string>): ProductsList {
  return {
    products: summarizeProducts(purchases, names),
    purchases,
    totalNetMinor: checkedSum(purchases.map((purchase) => purchase.netMinor)),
    discountMinor: checkedSum(purchases.map((purchase) => purchase.discountMinor)),
    names,
  };
}

/** Every product bought in the currency and window, with its purchases. */
export async function loadProductsList(client: ReportClient, currency: string, window: DateWindow): Promise<ProductsList> {
  const [purchases, names] = await Promise.all([loadPurchases(client, currency, window), loadProductNames(client)]);

  return productsListOf(purchases, names);
}

export interface Store {
  readonly storeID: string;
  readonly storeName: string;
}

/** The named stores of `purchases`, A to Z (folded), for the Store filter (P10). */
export function storesOf(purchases: readonly ProductPurchase[]): readonly Store[] {
  const stores = new Map<string, string>();
  for (const purchase of purchases) {
    if (purchase.storeID !== null) {
      stores.set(purchase.storeID, purchase.storeName ?? "");
    }
  }

  return [...stores]
    .map(([storeID, storeName]) => ({ storeID, storeName }))
    .sort((a, b) => compareCodeUnits(ledgerFold(a.storeName), ledgerFold(b.storeName)) || compareCodeUnits(a.storeID, b.storeID));
}

/** The list narrowed to one store's purchases; `storeID` null keeps every purchase. */
export function atStore(list: ProductsList, storeID: string | null): ProductsList {
  return storeID === null ? list : productsListOf(list.purchases.filter((purchase) => purchase.storeID === storeID), list.names);
}

/** A product's price change from its first to its last purchase in the window. */
export function priceChange(product: ProductSummary): Change {
  return changeOf(product.lastPriceMinor, product.firstPriceMinor);
}

/** How many products the price watch shows (Design details, Products). */
export const priceWatchLimit = 4;

/**
 * The price watch: products bought at least twice in the window whose last price differs from the
 * first, the largest change (either way, by fraction) first, then label and key.
 */
export function priceWatch(products: readonly ProductSummary[], limit = priceWatchLimit): readonly ProductSummary[] {
  const size = (product: ProductSummary): number => Math.abs(priceChange(product).fraction ?? 0);

  return products
    .filter((product) => product.timesBought >= 2 && product.firstPriceMinor > 0n && product.lastPriceMinor !== product.firstPriceMinor)
    .sort((a, b) => size(b) - size(a) || compareCodeUnits(a.label, b.label) || compareCodeUnits(a.normalizedKey, b.normalizedKey))
    .slice(0, limit);
}

/** How the list is ordered: total (largest first), times bought, price change (largest rise first) or name. */
export const productSorts = ["amount", "times", "change", "name"] as const;

export type ProductSort = (typeof productSorts)[number];

export function isProductSort(value: string): value is ProductSort {
  return (productSorts as readonly string[]).includes(value);
}

/** The change filter: every product, those whose last price is above the first, or below it. */
export const productFilters = ["all", "up", "down"] as const;

export type ProductFilter = (typeof productFilters)[number];

/**
 * The products whose label contains `query` (folded with `ledgerFold`) and that pass `filter`. "up"
 * and "down" follow the change chip, so a change within 5% ("as usual") is in neither, and a product
 * bought once is in neither.
 */
export function filterProducts(products: readonly ProductSummary[], query: string, filter: ProductFilter): readonly ProductSummary[] {
  const folded = ledgerFold(query.trim());

  return products.filter(
    (product) =>
      (folded === "" || ledgerFold(product.label).includes(folded)) &&
      (filter === "all" || (product.timesBought > 1 && priceChange(product).kind === filter)),
  );
}

/**
 * Orders products. "amount" keeps `summarizeProducts`' order (total, largest first); "times" is the
 * most often bought first, then total; "change" is the largest rise by fraction first, products bought
 * once last; "name" is A to Z, folded. Ties end on the key.
 */
export function sortProducts(products: readonly ProductSummary[], sort: ProductSort): readonly ProductSummary[] {
  if (sort === "amount") {
    return products;
  }
  const byKey = (a: ProductSummary, b: ProductSummary): number => compareCodeUnits(a.normalizedKey, b.normalizedKey);
  const total = (a: ProductSummary, b: ProductSummary): number => (a.totalNetMinor === b.totalNetMinor ? 0 : a.totalNetMinor > b.totalNetMinor ? -1 : 1);
  const rise = (product: ProductSummary): number =>
    product.timesBought < 2 ? Number.NEGATIVE_INFINITY : (priceChange(product).fraction ?? Number.POSITIVE_INFINITY);
  const compare =
    sort === "times"
      ? (a: ProductSummary, b: ProductSummary): number => b.timesBought - a.timesBought || total(a, b) || byKey(a, b)
      : sort === "change"
        ? (a: ProductSummary, b: ProductSummary): number => {
            const x = rise(a);
            const y = rise(b);

            return (x === y ? 0 : x > y ? -1 : 1) || byKey(a, b);
          }
        : (a: ProductSummary, b: ProductSummary): number => compareCodeUnits(ledgerFold(a.label), ledgerFold(b.label)) || byKey(a, b);

  return [...products].sort(compare);
}

/** Every date a purchase can have: for a product looked up outside the period, and the detail. */
const allTime: DateWindow = { startDate: "0001-01-01", endDateExclusive: "9999-12-31" };

/**
 * Every purchase of one product in the currency, over all time, oldest first: the product detail
 * (R22), which shows the whole price history as the D8 prototype's did, whatever the period.
 */
export function loadProductHistory(client: ReportClient, currency: string, normalizedKey: string): Promise<readonly ProductPurchase[]> {
  return loadPurchases(client, currency, allTime, normalizedKey);
}

export interface StorePrice {
  /** The store's payee id; null for the purchases whose transaction has no payee. */
  readonly storeID: string | null;
  readonly storeName: string | null;
  /** How many purchases at the store. */
  readonly count: number;
  /** The average price paid (net), rounded half away from zero. */
  readonly averageMinor: bigint;
}

/**
 * A product's purchases by store: the cheapest average first, then the most purchases, then the name
 * and id. The purchases without a store come last, whatever their average.
 */
export function storePrices(purchases: readonly ProductPurchase[]): readonly StorePrice[] {
  const byStore = new Map<string | null, ProductPurchase[]>();
  for (const purchase of purchases) {
    const lines = byStore.get(purchase.storeID) ?? [];
    lines.push(purchase);
    byStore.set(purchase.storeID, lines);
  }
  const stores: StorePrice[] = [];
  for (const [storeID, lines] of byStore) {
    stores.push({
      storeID,
      storeName: lines[lines.length - 1]?.storeName ?? null,
      count: lines.length,
      averageMinor: BigInt(roundedAverage(checkedSum(lines.map((line) => line.netMinor)), lines.length)),
    });
  }

  return stores.sort(
    (a, b) =>
      Number(a.storeID === null) - Number(b.storeID === null) ||
      (a.averageMinor === b.averageMinor ? 0 : a.averageMinor < b.averageMinor ? -1 : 1) ||
      b.count - a.count ||
      compareCodeUnits(ledgerFold(a.storeName ?? ""), ledgerFold(b.storeName ?? "")) ||
      compareCodeUnits(a.storeID ?? "", b.storeID ?? ""),
  );
}

/**
 * The cheapest store on average, from `storePrices`: only when the product was bought at two stores
 * or more, so there is something to compare. Purchases without a store are never the cheapest.
 */
export function cheapestStore(stores: readonly StorePrice[]): StorePrice | null {
  const named = stores.filter((store) => store.storeID !== null);

  return named.length >= 2 ? (named[0] ?? null) : null;
}

/** The average price over every purchase, rounded half away from zero; null without purchases. */
export function averagePrice(purchases: readonly ProductPurchase[]): bigint | null {
  return purchases.length === 0 ? null : BigInt(roundedAverage(checkedSum(purchases.map((line) => line.netMinor)), purchases.length));
}

/** The dearest purchase, the latest on a tie; null without purchases. */
export function highestPurchase(purchases: readonly ProductPurchase[]): ProductPurchase | null {
  let highest: ProductPurchase | null = null;
  for (const purchase of purchases) {
    if (highest === null || BigInt(purchase.netMinor) >= BigInt(highest.netMinor)) {
      highest = purchase;
    }
  }

  return highest;
}

/** The cheapest purchase, the earliest on a tie; null without purchases. */
export function lowestPurchase(purchases: readonly ProductPurchase[]): ProductPurchase | null {
  let lowest: ProductPurchase | null = null;
  for (const purchase of purchases) {
    if (lowest === null || BigInt(purchase.netMinor) < BigInt(lowest.netMinor)) {
      lowest = purchase;
    }
  }

  return lowest;
}

/**
 * The product a token names, over every purchase in the currency: for a product the address names
 * but the period's list does not hold. Null when no product has that token.
 */
export async function findProduct(client: ReportClient, currency: string, token: string): Promise<ProductSummary | null> {
  const list = await loadProductsList(client, currency, allTime);

  return list.products.find((product) => product.token === token) ?? null;
}
