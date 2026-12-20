import { productToken } from "../app/route";
import { fixtureClient, receiptsFixtureClient } from "../reports/fixture";
import { runReport } from "../reports/run";
import type { ReportClient } from "../reports/run";
import { describe, expect, it } from "../test/runner";
import { changeOf } from "./Figures";
import {
  atStore,
  averagePrice,
  cheapestStore,
  filterProducts,
  findProduct,
  highestPurchase,
  loadProductHistory,
  loadProductsList,
  loadPurchases,
  lowestPurchase,
  priceChange,
  priceWatch,
  type ProductPurchase,
  sortProducts,
  storePrices,
  storesOf,
} from "./productsList";

const months = (from: string, to: string) => ({ startDate: `${from}-01`, endDateExclusive: `${to}-01` });
const windows = [
  months("2026-08", "2026-09"),
  months("2026-09", "2026-10"),
  months("2026-10", "2026-11"),
  months("2026-08", "2026-11"),
  { startDate: "2026-09-12", endDateExclusive: "2026-09-13" },
  { startDate: "2000-01-01", endDateExclusive: "2100-01-01" },
  months("2025-01", "2025-02"), // no receipts
];

async function agreesWithTopProducts(client: ReportClient): Promise<void> {
  for (const window of windows) {
    const [list, top] = await Promise.all([
      loadProductsList(client, "EUR", window),
      runReport(client, "topProducts", { currency: "EUR", ...window, limit: 1_000_000 }),
    ]);
    expect(list.products.map((p) => p.normalizedKey)).toEqual(top.map((p) => p.normalizedKey));
    expect(list.products.map((p) => p.label)).toEqual(top.map((p) => p.label));
    expect(list.products.map((p) => p.totalNetMinor)).toEqual(top.map((p) => BigInt(p.totalNetMinor)));
    expect(list.products.map((p) => p.timesBought)).toEqual(top.map((p) => Number(p.lineCount)));
    expect(list.products.map((p) => p.lastDate)).toEqual(top.map((p) => p.lastSeen));
    // The purchases add up to topProducts' total, product by product and in all.
    expect(list.totalNetMinor).toBe(top.reduce((sum, p) => sum + BigInt(p.totalNetMinor), 0n));
    for (const product of list.products) {
      const lines = list.purchases.filter((purchase) => purchase.normalizedKey === product.normalizedKey);
      expect(lines.reduce((sum, line) => sum + BigInt(line.netMinor), 0n)).toBe(product.totalNetMinor);
      expect(lines.length).toBe(product.timesBought);
    }
  }
}

describe("productsList (RD7, R20)", () => {
  it("adds up to topProducts in every window (property, plain and extended fixtures)", async () => {
    await agreesWithTopProducts(await fixtureClient());
    await agreesWithTopProducts(await receiptsFixtureClient());
  });

  it("names each purchase's store by its transaction's payee", async () => {
    const client = await receiptsFixtureClient();
    const purchases = await loadPurchases(client, "EUR", months("2026-08", "2026-11"));
    expect(purchases.length).toBe(12);
    const { columns, rows } = await client.query("SELECT t.id, p.id, p.name FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id", []);
    expect(columns.length).toBe(3);
    const payeeOf = new Map(rows.map((row) => [String(row[0]), { id: row[1] ?? null, name: row[2] ?? null }]));
    for (const purchase of purchases) {
      expect({ id: purchase.storeID, name: purchase.storeName }).toEqual(payeeOf.get(purchase.transactionID));
    }
    const store = (suffix: string): string | null => purchases.find((p) => p.lineID.endsWith(suffix))?.storeName ?? null;
    expect(store("-000000000011")).toBe("Supermarket Alfa");
    expect(store("-000000000031")).toBe("Supermarket Beta");
  });

  it("dates a purchase by its receipt, else by its transaction, oldest first", async () => {
    const purchases = await loadPurchases(await receiptsFixtureClient(), "EUR", months("2026-08", "2026-11"));
    expect(purchases.find((p) => p.lineID.endsWith("-000000000051"))?.date).toBe("2026-10-14");
    const order = purchases.map((p) => `${p.date}|${p.lineID}`);
    expect(order).toEqual([...order].sort());
  });

  it("keeps gross, discount and paid per purchase, and one product's purchases on their own", async () => {
    const client = await receiptsFixtureClient();
    const milk: readonly ProductPurchase[] = await loadPurchases(client, "EUR", months("2026-08", "2026-11"), "bio milk 1l");
    expect(milk.map((p) => [p.date, p.storeName, BigInt(p.grossMinor), BigInt(p.discountMinor), BigInt(p.netMinor)])).toEqual([
      ["2026-08-10", "Supermarket Alfa", 300n, 0n, 300n],
      ["2026-08-18", "Supermarket Beta", 299n, 0n, 299n],
      ["2026-09-12", "Supermarket Alfa", 320n, 0n, 320n],
      ["2026-09-20", "Supermarket Beta", 350n, 0n, 350n],
      ["2026-10-11", "Supermarket Alfa", 360n, 30n, 330n],
    ]);
  });

  it("gives each product its times bought, total, first and last price, and a token", async () => {
    const list = await loadProductsList(await receiptsFixtureClient(), "EUR", months("2026-08", "2026-11"));
    const milk = list.products.find((p) => p.normalizedKey === "bio milk 1l");
    expect(milk).toEqual({
      normalizedKey: "bio milk 1l",
      token: productToken("bio milk 1l"),
      label: "BIO MILK 1L",
      timesBought: 5,
      totalNetMinor: 1599n,
      firstDate: "2026-08-10",
      firstPriceMinor: 300n,
      lastDate: "2026-10-11",
      lastPriceMinor: 330n,
    });
    // No product memory: the latest line's description.
    expect(list.products.find((p) => p.normalizedKey === "olive oil 750ml")?.label).toBe("Olive oil 750ml");
    expect(priceChange(milk!)).toEqual(changeOf(330n, 300n));
  });

  it("watches the largest price changes of products bought at least twice", async () => {
    const client = await receiptsFixtureClient();
    const autumn = await loadProductsList(client, "EUR", months("2026-08", "2026-11"));
    // Apples +20%, milk +10%, bread +6.7%; olive oil and dish soap were bought once.
    expect(priceWatch(autumn.products).map((p) => p.normalizedKey)).toEqual(["apples 1kg", "bio milk 1l", "whole grain bread"]);
    expect(priceWatch(autumn.products, 2).length).toBe(2);
    // In September only milk was bought twice.
    const september = await loadProductsList(client, "EUR", months("2026-09", "2026-10"));
    expect(priceWatch(september.products).map((p) => p.normalizedKey)).toEqual(["bio milk 1l"]);
  });
});

describe("the Products list's search, filter and sort (R21)", () => {
  const autumn = months("2026-08", "2026-11");
  const keys = (products: readonly { readonly normalizedKey: string }[]): string[] => products.map((p) => p.normalizedKey);

  it("searches labels folded and filters by the change chip", async () => {
    const { products } = await loadProductsList(await receiptsFixtureClient(), "EUR", autumn);
    expect(keys(filterProducts(products, "  bio MILK", "all"))).toEqual(["bio milk 1l"]);
    // Bread +6.7%, milk +10%, apples +20% are up; once-bought products are neither up nor down.
    expect(keys(filterProducts(products, "", "up")).sort()).toEqual(["apples 1kg", "bio milk 1l", "whole grain bread"]);
    expect(keys(filterProducts(products, "", "down"))).toEqual([]);
  });

  it("sorts by times bought, change (once-bought last) and name", async () => {
    const { products } = await loadProductsList(await receiptsFixtureClient(), "EUR", autumn);
    expect(sortProducts(products, "amount")).toBe(products);
    expect(keys(sortProducts(products, "times"))).toEqual(["bio milk 1l", "apples 1kg", "whole grain bread", "olive oil 750ml", "dish soap"]);
    expect(keys(sortProducts(products, "change"))).toEqual(["apples 1kg", "bio milk 1l", "whole grain bread", "dish soap", "olive oil 750ml"]);
    expect(keys(sortProducts(products, "name"))).toEqual(["apples 1kg", "bio milk 1l", "dish soap", "olive oil 750ml", "whole grain bread"]);
  });

  it("finds a product by token over all time, and nothing for an unknown token", async () => {
    const client = await receiptsFixtureClient();
    const milk = await findProduct(client, "EUR", productToken("bio milk 1l"));
    expect(milk?.label).toBe("BIO MILK 1L");
    expect(milk?.timesBought).toBe(5);
    expect(await findProduct(client, "EUR", productToken("no such product"))).toBe(null);
    expect(await findProduct(client, "RON", productToken("bio milk 1l"))).toBe(null);
  });
});

/** A purchase for the store tests: only the store and the price matter. */
function purchase(lineID: string, storeID: string | null, netMinor: number, date = "2026-09-01"): ProductPurchase {
  return {
    lineID,
    normalizedKey: "tea",
    description: "Tea",
    date,
    receiptID: `r${lineID}`,
    transactionID: `t${lineID}`,
    storeID,
    storeName: storeID === null ? null : `Store ${storeID}`,
    grossMinor: netMinor,
    discountMinor: 0,
    netMinor,
    categoryName: "Groceries",
  };
}

describe("the product detail (R22)", () => {
  it("loads every purchase over all time, as productPriceHistory does (property)", async () => {
    for (const client of [await fixtureClient(), await receiptsFixtureClient()]) {
      for (const key of ["bio milk 1l", "apples 1kg", "whole grain bread", "dish soap", "no such product"]) {
        const [history, report] = await Promise.all([
          loadProductHistory(client, "EUR", key),
          runReport(client, "productPriceHistory", { currency: "EUR", normalizedKey: key }),
        ]);
        expect(history.map((p) => [p.lineID, p.date, BigInt(p.grossMinor), BigInt(p.discountMinor), BigInt(p.netMinor)])).toEqual(
          report.map((p) => [p.lineID, p.date, BigInt(p.grossMinor), BigInt(p.discountMinor), BigInt(p.netMinor)]),
        );
      }
    }
  });

  it("averages each store's price and names the cheapest", async () => {
    const milk = await loadProductHistory(await receiptsFixtureClient(), "EUR", "bio milk 1l");
    // Alfa: 300, 320, 330 (316.67); Beta: 299, 350 (324.5, half away from zero).
    const stores = storePrices(milk);
    expect(stores.map((s) => [s.storeName, s.count, s.averageMinor])).toEqual([
      ["Supermarket Alfa", 3, 317n],
      ["Supermarket Beta", 2, 325n],
    ]);
    expect(cheapestStore(stores)?.storeName).toBe("Supermarket Alfa");
    expect(averagePrice(milk)).toBe(320n); // 1,599 / 5
    expect(lowestPurchase(milk)?.date).toBe("2026-08-18");
  });

  it("has no cheapest store with one store, and never names purchases without a store", () => {
    const oneStore = [purchase("1", "a", 200), purchase("2", "a", 220)];
    expect(cheapestStore(storePrices(oneStore))).toBe(null);
    const withNone = [purchase("1", "a", 200), purchase("2", null, 100), purchase("3", null, 120)];
    expect(storePrices(withNone).map((s) => s.storeID)).toEqual(["a", null]);
    expect(cheapestStore(storePrices(withNone))).toBe(null);
    const two = [...withNone, purchase("4", "b", 190)];
    expect(storePrices(two).map((s) => s.storeID)).toEqual(["b", "a", null]);
    expect(cheapestStore(storePrices(two))?.storeID).toBe("b");
  });

  it("breaks an equal average on purchases, then the store's name", () => {
    const stores = storePrices([purchase("1", "b", 200), purchase("2", "a", 200), purchase("3", "c", 150), purchase("4", "c", 250)]);
    expect(stores.map((s) => s.storeID)).toEqual(["c", "a", "b"]);
  });

  it("takes the earliest of equal lowest prices, and nothing without purchases", () => {
    expect(lowestPurchase([purchase("1", "a", 300), purchase("2", "b", 250), purchase("3", "a", 250)])?.lineID).toBe("2");
    expect(lowestPurchase([])).toBe(null);
    expect(averagePrice([])).toBe(null);
  });

  it("takes the latest of equal highest prices, and nothing without purchases", () => {
    expect(highestPurchase([purchase("1", "a", 300), purchase("2", "b", 250), purchase("3", "a", 300)])?.lineID).toBe("3");
    expect(highestPurchase([])).toBe(null);
  });
});

describe("the Store filter (P10)", () => {
  it("lists the named stores A to Z and narrows the list, its totals and discounts to one", async () => {
    const list = await loadProductsList(await receiptsFixtureClient(), "EUR", months("2025-11", "2026-11"));
    const stores = storesOf(list.purchases);
    expect(stores.map((s) => s.storeName)).toEqual(["Supermarket Alfa", "Supermarket Beta"]);
    const beta = stores[1]?.storeID ?? null;
    const atBeta = atStore(list, beta);
    expect(atBeta.purchases.every((p) => p.storeID === beta)).toBe(true);
    expect(atBeta.totalNetMinor).toBe(atBeta.purchases.reduce((sum, p) => sum + BigInt(p.netMinor), 0n));
    expect(atBeta.products.length < list.products.length).toBe(true);
    expect(list.discountMinor).toBe(80n); // bread on 2026-09-12 and milk on 2026-10-11, both at Alfa
    expect(atBeta.discountMinor).toBe(0n);
    expect(atStore(list, null)).toBe(list);
  });
});
