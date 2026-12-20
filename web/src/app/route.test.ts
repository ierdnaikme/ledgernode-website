import { describe, expect, it } from "../test/runner";
import { defaultView, formatRoute, parseRoute, productToken, routeTo, viewIds } from "./route";

const payeeId = "1B676976-85C5-4E10-AD95-8673FF4B024F";

describe("routes", () => {
  it("round-trip every view through format and parse", () => {
    for (const view of viewIds) {
      const parsed = parseRoute(formatRoute(routeTo(view)));
      expect(parsed.exact).toBe(true);
      expect(parsed.route.view).toBe(view);
    }
    for (const [view, param] of [
      ["payees", "payee"],
      ["transactions", "account"],
      ["categories", "category"],
      ["products", "product"],
      ["review", "item"],
    ] as const) {
      const route = routeTo(view, { [param]: payeeId });
      const parsed = parseRoute(formatRoute(route));
      expect(parsed.exact).toBe(true);
      expect(parsed.route).toEqual(route);
    }
  });

  it("opens the default view for an empty address", () => {
    for (const hash of ["", "#", "#/"]) {
      expect(parseRoute(hash)).toEqual({ route: routeTo(defaultView), exact: true });
    }
  });

  it("falls back from an unknown view to the default view, and asks for a correction", () => {
    expect(parseRoute("#/nowhere")).toEqual({ route: routeTo(defaultView), exact: false });
    expect(parseRoute("#/nowhere?payee=" + payeeId)).toEqual({ route: routeTo(defaultView), exact: false });
    expect(parseRoute("#payees")).toEqual({ route: routeTo(defaultView), exact: false });
  });

  it("drops a malformed or foreign parameter and keeps the view", () => {
    expect(parseRoute("#/payees?payee=Cafe%20Luna")).toEqual({ route: routeTo("payees"), exact: false });
    expect(parseRoute("#/payees?account=" + payeeId)).toEqual({ route: routeTo("payees"), exact: false });
    expect(parseRoute("#/payees?payee=" + "a".repeat(129))).toEqual({ route: routeTo("payees"), exact: false });
    expect(parseRoute(`#/payees?payee=${payeeId}&payee=X`)).toEqual({ route: routeTo("payees", { payee: payeeId }), exact: false });
    expect(parseRoute("#/accounts?")).toEqual({ route: routeTo("accounts"), exact: false });
    // A review item is a fixed reason key and a transaction id, written without escapes.
    expect(formatRoute(routeTo("review", { item: `uncategorized.${payeeId}` }))).toBe(`#/review?item=uncategorized.${payeeId}`);
  });

  it("never treats a setup address as a route", () => {
    const parsed = parseRoute("#setup=q2v8fP1n6Vd4Zr0Jx3Bk7Tq9Lm5Hc1Ys8Wn2Ge4Ra6A");
    expect(parsed.route).toEqual(routeTo(defaultView));
    expect(parsed.exact).toBe(false);
  });

  it("never writes a name into the address", () => {
    const named = { view: "payees", params: { payee: "Café Luna", name: "Café Luna", search: "luna" } } as unknown as Parameters<typeof formatRoute>[0];
    const text = formatRoute(named);
    expect(text).toBe("#/payees");
    expect(text.includes("Luna")).toBe(false);
    const token = productToken("oat milk 1l");
    expect(/^p[0-9a-f]{16}$/.test(token)).toBe(true);
    expect(productToken("oat milk 1l")).toBe(token);
    expect(productToken("oat milk 2l") === token).toBe(false);
    expect(formatRoute(routeTo("products", { product: token })).includes("milk")).toBe(false);
  });
});
