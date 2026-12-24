import { productToken } from "../app/route";
import { fixtureClient, fixtureClient13, fixtureClient14WithReportingDates, fixtureProducts, productsFixtureClient, receiptsFixtureClient } from "../reports/fixture";
import { runReport } from "../reports/run";
import type { ReportClient } from "../reports/run";
import { describe, expect, it } from "../test/runner";
import { changeOf } from "./Figures";
import { type Compared, comparedPurchases, type Price, priceMinor } from "./productPrices";
import {
  atStore,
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
  productNamed,
  type ProductPurchase,
  type ProductSummary,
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

const keyOf = (product: ProductSummary): string => product.texts.join("+");

const linePrice = (netMinor: number): Price => ({ netMinor: BigInt(netMinor), amount: 1n, unit: null });

const literPrice = (netMinor: number, amount: number): Price => ({ netMinor: BigInt(netMinor), amount: BigInt(amount), unit: "ml" });

/**
 * `topProducts` groups by text and dates a line by its receipt. In a mirror without names, whose
 * receipts have the dates of their transactions, the list says the same.
 */
async function agreesWithTopProducts(client: ReportClient): Promise<void> {
  for (const window of windows) {
    const [list, top] = await Promise.all([
      loadProductsList(client, "EUR", window),
      runReport(client, "topProducts", { currency: "EUR", ...window, limit: 1_000_000 }),
    ]);
    // Equal totals under equal labels are ordered by the token here, so compare them by text.
    expect(list.products.map(keyOf)).toEqual(top.map((p) => p.normalizedKey));
    expect(list.products.map((p) => p.label)).toEqual(top.map((p) => p.label));
    expect(list.products.map((p) => p.totalNetMinor)).toEqual(top.map((p) => BigInt(p.totalNetMinor)));
    expect(list.products.map((p) => p.timesBought)).toEqual(top.map((p) => Number(p.lineCount)));
    expect(list.products.map((p) => p.lastDate)).toEqual(top.map((p) => p.lastSeen));
    // The purchases add up to topProducts' total, product by product and in all.
    expect(list.totalNetMinor).toBe(top.reduce((sum, p) => sum + BigInt(p.totalNetMinor), 0n));
    for (const product of list.products) {
      const lines = list.purchases.filter((purchase) => purchase.normalizedKey === product.texts[0]);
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

  it("dates a purchase by its transaction, oldest first", async () => {
    const purchases = await loadPurchases(await receiptsFixtureClient(), "EUR", months("2026-08", "2026-11"));
    expect(purchases.find((p) => p.lineID.endsWith("-000000000051"))?.date).toBe("2026-10-14");
    const order = purchases.map((p) => `${p.date}|${p.lineID}`);
    expect(order).toEqual([...order].sort());
  });

  it("keeps gross, discount and paid per purchase, and one product's purchases on their own", async () => {
    const client = await receiptsFixtureClient();
    const milk = await loadPurchases(client, "EUR", months("2026-08", "2026-11"), textKey("bio milk 1l"));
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
    const milk = list.products.find((p) => p.texts.includes("bio milk 1l"));
    expect(milk).toEqual({
      token: productToken("bio milk 1l"),
      label: "BIO MILK 1L",
      commonName: null,
      texts: ["bio milk 1l"],
      timesBought: 5,
      totalNetMinor: 1599n,
      timesCompared: 5,
      firstDate: "2026-08-10",
      firstPrice: linePrice(300),
      lastDate: "2026-10-11",
      lastPrice: linePrice(330),
    });
    // No product memory: the latest line's description.
    expect(list.products.find((p) => p.texts.includes("olive oil 750ml"))?.label).toBe("Olive oil 750ml");
    expect(priceChange(milk!)).toEqual(changeOf(330n, 300n));
  });

  it("watches the largest price changes of products bought at least twice", async () => {
    const client = await receiptsFixtureClient();
    const autumn = await loadProductsList(client, "EUR", months("2026-08", "2026-11"));
    // Apples +20%, milk +10%, bread +6.7%; olive oil and dish soap were bought once.
    expect(priceWatch(autumn.products).map(keyOf)).toEqual(["apples 1kg", "bio milk 1l", "whole grain bread"]);
    expect(priceWatch(autumn.products, 2).length).toBe(2);
    // In September only milk was bought twice.
    const september = await loadProductsList(client, "EUR", months("2026-09", "2026-10"));
    expect(priceWatch(september.products).map(keyOf)).toEqual(["bio milk 1l"]);
  });
});

describe("the Products list's search, filter and sort (R21)", () => {
  const autumn = months("2026-08", "2026-11");
  const keys = (products: readonly ProductSummary[]): string[] => products.map(keyOf);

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

/** Picks the purchases of a text without a product. */
function textKey(text: string): Pick<ProductSummary, "token" | "texts"> {
  return { token: productToken(text), texts: [text] };
}

/** A purchase for the store tests: only the store and the price matter. */
function purchase(lineID: string, storeID: string | null, netMinor: number, date = "2026-09-01"): ProductPurchase {
  return {
    lineID,
    normalizedKey: "tea",
    description: "Tea",
    product: null,
    quantity: null,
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

const perLine = (...purchases: ProductPurchase[]): Compared<ProductPurchase> => ({ unit: null, purchases });

describe("the product detail (R22)", () => {
  it("loads every purchase over all time, as productPriceHistory does (property)", async () => {
    for (const client of [await fixtureClient(), await receiptsFixtureClient()]) {
      for (const key of ["bio milk 1l", "apples 1kg", "whole grain bread", "dish soap", "no such product"]) {
        const [history, report] = await Promise.all([
          loadProductHistory(client, "EUR", textKey(key)),
          runReport(client, "productPriceHistory", { currency: "EUR", normalizedKey: key }),
        ]);
        expect(history.map((p) => [p.lineID, p.date, BigInt(p.grossMinor), BigInt(p.discountMinor), BigInt(p.netMinor)])).toEqual(
          report.map((p) => [p.lineID, p.date, BigInt(p.grossMinor), BigInt(p.discountMinor), BigInt(p.netMinor)]),
        );
      }
    }
  });

  it("averages each store's price and names the cheapest", async () => {
    const milk = comparedPurchases(await loadProductHistory(await receiptsFixtureClient(), "EUR", textKey("bio milk 1l")));
    // Alfa: 300, 320, 330 (316.67); Beta: 299, 350 (324.5, half up).
    const stores = storePrices(milk);
    expect(stores.map((s) => [s.storeName, s.count, priceMinor(s.average)])).toEqual([
      ["Supermarket Alfa", 3, 317n],
      ["Supermarket Beta", 2, 325n],
    ]);
    expect(cheapestStore(stores)?.storeName).toBe("Supermarket Alfa");
    expect(lowestPurchase(milk)?.date).toBe("2026-08-18");
  });

  it("has no cheapest store with one store, and never names purchases without a store", () => {
    const oneStore = perLine(purchase("1", "a", 200), purchase("2", "a", 220));
    expect(cheapestStore(storePrices(oneStore))).toBe(null);
    const withNone = perLine(purchase("1", "a", 200), purchase("2", null, 100), purchase("3", null, 120));
    expect(storePrices(withNone).map((s) => s.storeID)).toEqual(["a", null]);
    expect(cheapestStore(storePrices(withNone))).toBe(null);
    const two = perLine(...withNone.purchases, purchase("4", "b", 190));
    expect(storePrices(two).map((s) => s.storeID)).toEqual(["b", "a", null]);
    expect(cheapestStore(storePrices(two))?.storeID).toBe("b");
  });

  it("breaks an equal average on purchases, then the store's name", () => {
    const stores = storePrices(perLine(purchase("1", "b", 200), purchase("2", "a", 200), purchase("3", "c", 150), purchase("4", "c", 250)));
    expect(stores.map((s) => s.storeID)).toEqual(["c", "a", "b"]);
  });

  it("takes the earliest of equal lowest prices, and nothing without purchases", () => {
    expect(lowestPurchase(perLine(purchase("1", "a", 300), purchase("2", "b", 250), purchase("3", "a", 250)))?.lineID).toBe("2");
    expect(lowestPurchase(perLine())).toBe(null);
  });

  it("takes the latest of equal highest prices, and nothing without purchases", () => {
    expect(highestPurchase(perLine(purchase("1", "a", 300), purchase("2", "b", 250), purchase("3", "a", 300)))?.lineID).toBe("3");
    expect(highestPurchase(perLine())).toBe(null);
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

describe("products named on the phone (mirror 1.5)", () => {
  const ever = months("2026-08", "2026-11");
  const named = (products: readonly ProductSummary[], id: string): ProductSummary => products.find((product) => product.token === id)!;

  it("are one row under their name, with every text and the whole total", async () => {
    const { products, totalNetMinor } = await loadProductsList(await productsFixtureClient(), "EUR", ever);
    expect(products.map((product) => product.label).sort()).toEqual(["Boulangerie Éloi Whole-grain bread", "Dish soap", "Gala apples", "Olive oil 750ml", "Organic milk"]);
    const apples = named(products, fixtureProducts.apples);
    expect([apples.commonName, apples.texts, apples.timesBought, apples.totalNetMinor]).toEqual(["Apples", ["apples 1kg", "apples loose"], 3, 800n]);
    // The same lines and money as without names.
    const unnamed = await loadProductsList(await receiptsFixtureClient(), "EUR", ever);
    expect(totalNetMinor).toBe(unnamed.totalNetMinor);
  });

  it("compare the price per liter, and per line of the text that cost the most without quantities", async () => {
    const { products } = await loadProductsList(await productsFixtureClient(), "EUR", ever);
    const milk = named(products, fixtureProducts.milk);
    // Aug 10: €3.00/L. The 2 L for €3.20 count on their reporting date, Oct 1. Oct 11 has no quantity.
    expect([milk.timesBought, milk.timesCompared]).toEqual([5, 4]);
    expect([milk.firstDate, milk.firstPrice]).toEqual(["2026-08-10", literPrice(300, 1000)]);
    expect([milk.lastDate, milk.lastPrice]).toEqual(["2026-10-01", literPrice(320, 2000)]);
    expect(priceChange(milk)?.kind).toBe("down");
    // "apples 1kg" cost 5.00 in two lines at one price, "apples loose" 3.00 in one.
    const apples = named(products, fixtureProducts.apples);
    expect([apples.timesCompared, apples.lastPrice]).toEqual([2, linePrice(250)]);
    expect(priceChange(apples)?.kind).toBe("usual");
    // Bread was bought twice, once with a quantity: nothing to compare.
    const bread = named(products, fixtureProducts.bread);
    expect([bread.timesBought, bread.timesCompared, priceChange(bread)]).toEqual([2, 1, null]);
    expect(priceWatch(products).map((product) => product.label)).toEqual(["Organic milk"]);
    expect(filterProducts(products, "", "down").map((product) => product.label)).toEqual(["Organic milk"]);
    // Milk fell, apples stayed; the others have nothing to compare and come last.
    expect(sortProducts(products, "change").slice(0, 2).map((product) => product.label)).toEqual(["Gala apples", "Organic milk"]);
  });

  it("count on the reporting date, also in a mirror without names", async () => {
    const [september, october] = [months("2026-09", "2026-10"), months("2026-10", "2026-11")];
    const client = await productsFixtureClient();
    expect((await loadProductsList(client, "EUR", september)).products.some((product) => product.label === "Dish soap")).toBe(false);
    expect((await loadProductsList(client, "EUR", october)).products.some((product) => product.label === "Dish soap")).toBe(true);
    const moved = await fixtureClient14WithReportingDates([{ transaction_id: "612EFDFE-1AA3-4C40-BDA5-5752B7B2364D", reporting_date: "2026-08-31" }]);
    try {
      const august = await loadProductsList(moved, "EUR", months("2026-08", "2026-09"));
      expect(august.products.map((product) => product.label)).toEqual(["Whole grain  bread", "Dish soap", "BIO MILK 1L"]);
      expect((await loadProductsList(moved, "EUR", september)).products).toEqual([]);
    } finally {
      moved.terminate();
    }
    expect((await loadProductsList(await fixtureClient13(), "EUR", september)).products.length).toBe(3);
  });

  it("are found by name, common name and text", async () => {
    const { products } = await loadProductsList(await productsFixtureClient(), "EUR", ever);
    for (const query of ["organic", "MILK", "bio milk 1l"]) {
      expect(filterProducts(products, query, "all").map((product) => product.label)).toEqual(["Organic milk"]);
    }
    expect(filterProducts(products, "eloi", "all").length).toBe(1);
    expect(filterProducts(products, "loose", "all").map((product) => product.label)).toEqual(["Gala apples"]);
  });

  it("are found by an address of one of their texts", async () => {
    const client = await productsFixtureClient();
    const { products } = await loadProductsList(client, "EUR", ever);
    for (const text of ["apples 1kg", "apples loose"]) {
      expect(productNamed(products, productToken(text))?.token).toBe(fixtureProducts.apples);
      expect((await findProduct(client, "EUR", productToken(text)))?.token).toBe(fixtureProducts.apples);
    }
    expect(productNamed(products, productToken("dish soap"))?.label).toBe("Dish soap");
    expect(await findProduct(client, "EUR", "00000000-0000-4000-8000-000000000000")).toBe(null);
  });

  it("have a history of all their texts, and stores compared per liter", async () => {
    const client = await productsFixtureClient();
    const { products } = await loadProductsList(client, "EUR", ever);
    expect((await loadProductHistory(client, "EUR", named(products, fixtureProducts.apples))).map((purchase) => purchase.normalizedKey)).toEqual(["apples 1kg", "apples 1kg", "apples loose"]);
    const milk = comparedPurchases(await loadProductHistory(client, "EUR", named(products, fixtureProducts.milk)));
    // Beta: 6.49 for 3 L (€2.16/L); Alfa: 6.20 for 3 L (€2.07/L). Per line Beta was dearer by 14 cents.
    expect(storePrices(milk).map((store) => [store.storeName, store.count, priceMinor(store.average)])).toEqual([
      ["Supermarket Alfa", 2, 207n],
      ["Supermarket Beta", 2, 216n],
    ]);
    expect(lowestPurchase(milk)?.date).toBe("2026-10-01");
    expect(highestPurchase(milk)?.date).toBe("2026-08-10");
  });
});
