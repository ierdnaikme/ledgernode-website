// The Products list and its purchases: the website's own queries over the
// receipt tables, run through the report client as `review/duplicateTwins.ts` does. Nothing here is
// in `registry.ts` or `spec/`.
//
// A purchase is one receipt line. It counts on its transaction's reporting date, as in the other
// reports and on the phone, not on the receipt's date as in `topProducts`; its store is the
// transaction's payee. A product is the lines whose texts lead to one product of the phone (mirror
// 1.5). A line whose text leads to none is grouped by its `normalized_key` and named by the product
// memory's display text, else by the description of its latest line in the window.
import { productToken } from "../app/route";
import { ledgerFold } from "../db/fold";
import { columnIndexes, type Int, intColumn, optionalText, textColumn } from "../reports/columns";
import { checkedSum } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { assertCurrencyCode } from "../reports/validate";
import { type Change, changeOf } from "./Figures";
import {
  averagePriceOf,
  type Compared,
  comparedPrice,
  comparedPurchases,
  comparePrices,
  isQuantityUnit,
  looksEqual,
  type Price,
  priceMove,
  type PricedPurchase,
} from "./productPrices";

/** A product as the phone names it. */
export interface NamedProduct {
  readonly id: string;
  readonly name: string;
  /** What it is in general, such as Water; null when the phone does not know. */
  readonly commonName: string | null;
}

export interface ProductPurchase extends PricedPurchase {
  readonly lineID: string;
  readonly normalizedKey: string;
  readonly description: string;
  /** The product its text leads to; null for a text without one, and for a mirror below 1.5. */
  readonly product: NamedProduct | null;
  /** `YYYY-MM-DD`: the transaction's reporting date. */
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
  /**
   * What the address names it by: the product's id, or `productToken` of a text without a product.
   * Never its name (RD1, T14).
   */
  readonly token: string;
  readonly label: string;
  readonly commonName: string | null;
  /** The `normalized_key`s of its lines in the window. One for a text without a product. */
  readonly texts: readonly string[];
  /** How many receipt lines in the window. */
  readonly timesBought: number;
  readonly totalNetMinor: bigint;
  /** How many of those lines have a price that can be compared (`comparedPurchases`). At least 1. */
  readonly timesCompared: number;
  /** The first and last of the compared purchases (by date, then line id), and their prices. */
  readonly firstDate: string;
  readonly firstPrice: Price;
  readonly lastDate: string;
  readonly lastPrice: Price;
}

export interface DateWindow {
  readonly startDate: string;
  readonly endDateExclusive: string;
}

const purchaseColumns = [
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
  "product_id",
  "product_name",
  "common_name",
  "amount",
  "unit",
] as const;

// The 1.4 and 1.5 tables exist, and are empty, for a mirror without them (mirror/load.ts).
const purchasesSql = (product: boolean): string => `
SELECT l.id AS line_id,
       l.normalized_key AS normalized_key,
       l.description AS description,
       COALESCE(d.reporting_date, t.transaction_date) AS line_date,
       r.id AS receipt_id,
       t.id AS transaction_id,
       p.id AS store_id,
       p.name AS store_name,
       l.gross_minor AS gross_minor,
       l.discount_minor AS discount_minor,
       l.net_minor AS net_minor,
       c.name AS category_name,
       n.id AS product_id,
       n.name AS product_name,
       n.common_name AS common_name,
       q.amount AS amount,
       q.unit AS unit
FROM receipt_lines l
JOIN receipts r ON r.id = l.receipt_id
JOIN transactions t ON t.id = r.transaction_id
LEFT JOIN transaction_reporting_dates d ON d.transaction_id = t.id
LEFT JOIN payees p ON p.id = t.payee_id
LEFT JOIN categories c ON c.id = l.category_id
LEFT JOIN product_texts x ON x.normalized_key = l.normalized_key
LEFT JOIN products n ON n.id = x.product_id
LEFT JOIN receipt_line_quantities q ON q.receipt_line_id = l.id
WHERE r.currency = ?
    AND COALESCE(d.reporting_date, t.transaction_date) >= ?
    AND COALESCE(d.reporting_date, t.transaction_date) < ?${product ? "\n    AND (n.id = ? OR (n.id IS NULL AND l.normalized_key = ?))" : ""}
ORDER BY line_date, l.id`;

const memoriesSql = "SELECT normalized_key, display_text FROM receipt_product_memories";

/** What picks one product's purchases: its token, and its texts when it has no product on the phone. */
type ProductKey = Pick<ProductSummary, "token" | "texts">;

/**
 * Every purchase in the currency and window, oldest first (by date, then line id); with `product`,
 * only that product's.
 */
export async function loadPurchases(client: ReportClient, currency: string, window: DateWindow, product?: ProductKey): Promise<readonly ProductPurchase[]> {
  assertCurrencyCode(currency);
  const params = [currency, window.startDate, window.endDateExclusive, ...(product === undefined ? [] : [product.token, product.texts[0] ?? ""])];
  const { columns, rows } = await client.query(purchasesSql(product !== undefined), params);
  const at = columnIndexes(columns, purchaseColumns);

  return rows.map((row) => {
    const productID = optionalText(row, at.product_id, "product_id");
    const unit = optionalText(row, at.unit, "unit");

    return {
      lineID: textColumn(row, at.line_id, "line_id"),
      normalizedKey: textColumn(row, at.normalized_key, "normalized_key"),
      description: textColumn(row, at.description, "description"),
      product:
        productID === null
          ? null
          : { id: productID, name: textColumn(row, at.product_name, "product_name"), commonName: optionalText(row, at.common_name, "common_name") },
      date: textColumn(row, at.line_date, "line_date"),
      receiptID: textColumn(row, at.receipt_id, "receipt_id"),
      transactionID: textColumn(row, at.transaction_id, "transaction_id"),
      storeID: optionalText(row, at.store_id, "store_id"),
      storeName: optionalText(row, at.store_name, "store_name"),
      grossMinor: intColumn(row, at.gross_minor, "gross_minor"),
      discountMinor: intColumn(row, at.discount_minor, "discount_minor"),
      netMinor: intColumn(row, at.net_minor, "net_minor"),
      // The mirror's CHECK admits only the three units.
      quantity: unit === null || !isQuantityUnit(unit) ? null : { amount: intColumn(row, at.amount, "amount"), unit },
      categoryName: optionalText(row, at.category_name, "category_name"),
    };
  });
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

/** What the address names a purchase's product by. */
function tokenOf(purchase: ProductPurchase): string {
  return purchase.product?.id ?? productToken(purchase.normalizedKey);
}

/**
 * Groups purchases (oldest first, as `loadPurchases` returns them) into products: total descending,
 * then label, then token.
 */
export function summarizeProducts(purchases: readonly ProductPurchase[], names: ReadonlyMap<string, string>): readonly ProductSummary[] {
  const groups = new Map<string, ProductPurchase[]>();
  // One token per text: hashing every line's text again would be most of the work.
  const tokens = new Map<string, string>();
  for (const purchase of purchases) {
    const token = tokens.get(purchase.normalizedKey) ?? tokenOf(purchase);
    tokens.set(purchase.normalizedKey, token);
    const lines = groups.get(token) ?? [];
    lines.push(purchase);
    groups.set(token, lines);
  }
  const products: ProductSummary[] = [];
  for (const [token, lines] of groups) {
    const latest = lines[lines.length - 1];
    const compared = comparedPurchases(lines);
    const first = compared.purchases[0];
    const last = compared.purchases[compared.purchases.length - 1];
    if (latest === undefined || first === undefined || last === undefined) {
      continue;
    }
    products.push({
      token,
      label: latest.product?.name ?? names.get(latest.normalizedKey) ?? latest.description,
      commonName: latest.product?.commonName ?? null,
      texts: [...new Set(lines.map((line) => line.normalizedKey))],
      timesBought: lines.length,
      totalNetMinor: checkedSum(lines.map((line) => line.netMinor)),
      timesCompared: compared.purchases.length,
      firstDate: first.date,
      firstPrice: comparedPrice(first, compared.unit),
      lastDate: last.date,
      lastPrice: comparedPrice(last, compared.unit),
    });
  }

  return products.sort(
    (a, b) =>
      (a.totalNetMinor === b.totalNetMinor ? 0 : a.totalNetMinor > b.totalNetMinor ? -1 : 1) ||
      compareCodeUnits(a.label, b.label) ||
      compareCodeUnits(a.token, b.token),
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

/**
 * How a product's price moved from its first to its last compared purchase in the window. Null with
 * fewer than two of them: then there is nothing to compare.
 */
export function priceChange(product: ProductSummary): Change | null {
  if (product.timesCompared < 2) {
    return null;
  }
  const { current, previous } = priceMove(product.firstPrice, product.lastPrice);

  return changeOf(current, previous);
}

/** How many products the price watch shows (Design details, Products). */
export const priceWatchLimit = 4;

/**
 * The price watch: products whose last price is shown as another amount than their first, the largest
 * change (either way, by fraction) first, then label and token.
 */
export function priceWatch(products: readonly ProductSummary[], limit = priceWatchLimit): readonly ProductSummary[] {
  const size = (product: ProductSummary): number => Math.abs(priceChange(product)?.fraction ?? 0);

  return products
    .filter((product) => product.timesCompared >= 2 && product.firstPrice.netMinor > 0n && !looksEqual(product.firstPrice, product.lastPrice))
    .sort((a, b) => size(b) - size(a) || compareCodeUnits(a.label, b.label) || compareCodeUnits(a.token, b.token))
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

/** Whether a product's name, its common name or one of its texts contains `folded`. */
export function matchesProduct(product: { readonly label: string; readonly commonName: string | null; readonly texts: readonly string[] }, folded: string): boolean {
  return [product.label, product.commonName ?? "", ...product.texts].some((text) => ledgerFold(text).includes(folded));
}

/**
 * The products that `query` finds (folded with `ledgerFold`) and that pass `filter`. "up" and "down"
 * follow the change chip, so a change within 5% ("as usual") is in neither, and neither is a product
 * without two prices to compare.
 */
export function filterProducts(products: readonly ProductSummary[], query: string, filter: ProductFilter): readonly ProductSummary[] {
  const folded = ledgerFold(query.trim());

  return products.filter(
    (product) => (folded === "" || matchesProduct(product, folded)) && (filter === "all" || priceChange(product)?.kind === filter),
  );
}

/**
 * Orders products. "amount" keeps `summarizeProducts`' order (total, largest first); "times" is the
 * most often bought first, then total; "change" is the largest rise by fraction first, products
 * without two prices to compare last; "name" is A to Z, folded. Ties end on the token.
 */
export function sortProducts(products: readonly ProductSummary[], sort: ProductSort): readonly ProductSummary[] {
  if (sort === "amount") {
    return products;
  }
  const byName = (a: ProductSummary, b: ProductSummary): number => compareCodeUnits(ledgerFold(a.label), ledgerFold(b.label)) || compareCodeUnits(a.token, b.token);
  const total = (a: ProductSummary, b: ProductSummary): number => (a.totalNetMinor === b.totalNetMinor ? 0 : a.totalNetMinor > b.totalNetMinor ? -1 : 1);
  const rise = (product: ProductSummary): number => {
    const change = priceChange(product);

    return change === null ? Number.NEGATIVE_INFINITY : (change.fraction ?? Number.POSITIVE_INFINITY);
  };
  const compare =
    sort === "times"
      ? (a: ProductSummary, b: ProductSummary): number => b.timesBought - a.timesBought || total(a, b) || byName(a, b)
      : sort === "change"
        ? (a: ProductSummary, b: ProductSummary): number => {
            const x = rise(a);
            const y = rise(b);

            return (x === y ? 0 : x > y ? -1 : 1) || byName(a, b);
          }
        : byName;

  return [...products].sort(compare);
}

/** Every date a purchase can have: for a product looked up outside the period, and the detail. */
const allTime: DateWindow = { startDate: "0001-01-01", endDateExclusive: "9999-12-31" };

/**
 * Every purchase of one product in the currency, over all time, oldest first: the product detail
 * (R22), which shows the whole price history as the D8 prototype's did, whatever the period.
 */
export function loadProductHistory(client: ReportClient, currency: string, product: ProductKey): Promise<readonly ProductPurchase[]> {
  return loadPurchases(client, currency, allTime, product);
}

export interface StorePrice {
  /** The store's payee id; null for the purchases whose transaction has no payee. */
  readonly storeID: string | null;
  readonly storeName: string | null;
  /** How many of the compared purchases were at the store. */
  readonly count: number;
  /** All the money for all the quantity. */
  readonly average: Price;
}

/**
 * The compared purchases of a product by store: the cheapest average first, then the most purchases,
 * then the name and id. The purchases without a store come last, whatever their average.
 */
export function storePrices(compared: Compared<ProductPurchase>): readonly StorePrice[] {
  const byStore = new Map<string | null, ProductPurchase[]>();
  for (const purchase of compared.purchases) {
    const lines = byStore.get(purchase.storeID) ?? [];
    lines.push(purchase);
    byStore.set(purchase.storeID, lines);
  }
  const stores: StorePrice[] = [];
  for (const [storeID, lines] of byStore) {
    const average = averagePriceOf({ unit: compared.unit, purchases: lines });
    if (average !== null) {
      stores.push({ storeID, storeName: lines[lines.length - 1]?.storeName ?? null, count: lines.length, average });
    }
  }

  return stores.sort(
    (a, b) =>
      Number(a.storeID === null) - Number(b.storeID === null) ||
      comparePrices(a.average, b.average) ||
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

/** The dearest of the compared purchases, the latest on a tie; null without purchases. */
export function highestPurchase(compared: Compared<ProductPurchase>): ProductPurchase | null {
  let highest: ProductPurchase | null = null;
  for (const purchase of compared.purchases) {
    if (highest === null || comparePrices(comparedPrice(purchase, compared.unit), comparedPrice(highest, compared.unit)) >= 0) {
      highest = purchase;
    }
  }

  return highest;
}

/** The cheapest of the compared purchases, the earliest on a tie; null without purchases. */
export function lowestPurchase(compared: Compared<ProductPurchase>): ProductPurchase | null {
  let lowest: ProductPurchase | null = null;
  for (const purchase of compared.purchases) {
    if (lowest === null || comparePrices(comparedPrice(purchase, compared.unit), comparedPrice(lowest, compared.unit)) < 0) {
      lowest = purchase;
    }
  }

  return lowest;
}

/**
 * The product a token names: its own token, or that of one of its texts. The second is an address from
 * before the text had a product; the view then replaces it.
 */
export function productNamed(products: readonly ProductSummary[], token: string): ProductSummary | null {
  return products.find((product) => product.token === token) ?? products.find((product) => product.texts.some((text) => productToken(text) === token)) ?? null;
}

/**
 * The product a token names, over every purchase in the currency: for a product the address names
 * but the period's list does not hold. Null when no product has that token.
 */
export async function findProduct(client: ReportClient, currency: string, token: string): Promise<ProductSummary | null> {
  const list = await loadProductsList(client, currency, allTime);

  return productNamed(list.products, token);
}
