import { render } from "preact";
import { basicFixtureClient, fixtureClient } from "../reports/fixture";
import { describe, expect, it } from "../test/runner";
import { filterJump, JumpDialog, type JumpData, jumpEntries, loadJumpData } from "./JumpDialog";
import { formatRoute, type Route } from "./route";

const data: JumpData = {
  accounts: [{ id: "A1", name: "Current account" }],
  categories: [{ id: "C1", name: "Groceries" }],
  payees: [
    { id: "P1", name: "Café Luna" },
    { id: "P2", name: "City Transit" },
  ],
  products: [{ key: "oat milk", name: "Oat milk" }],
};

async function until<T>(read: () => T | null | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = read();
    if (value !== null && value !== undefined && value !== false) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("Jump to", () => {
  it("finds a name folded as the phone folds: cafe finds Café", () => {
    const found = filterJump(jumpEntries(data, false), "cafe");
    expect(found.map((entry) => entry.name)).toEqual(["Café Luna"]);
    expect(filterJump(jumpEntries(data, false), "CAFÉ")[0]?.key).toBe("p:P1");
  });

  it("lists pages, accounts, categories, payees and products in that order, each opening its route", () => {
    const entries = jumpEntries(data, false);
    expect([...new Set(entries.map((entry) => entry.group))]).toEqual(["pages", "accounts", "categories", "payees", "products"]);
    const routeOf = (name: string): string => formatRoute(entries.find((entry) => entry.name === name)!.route);
    expect(routeOf("Current account")).toBe("#/transactions?account=A1");
    expect(routeOf("Groceries")).toBe("#/categories?category=C1");
    expect(routeOf("Café Luna")).toBe("#/payees?payee=P1");
    expect(routeOf("Oat milk").startsWith("#/products?product=p")).toBe(true);
    expect(routeOf("Oat milk").includes("milk")).toBe(false);
  });

  it("offers Needs review only when review is offered", () => {
    expect(jumpEntries(data, false).some((entry) => entry.route.view === "review")).toBe(false);
    expect(jumpEntries(data, true).some((entry) => entry.route.view === "review")).toBe(true);
  });

  it("offers products only from mirror minor 1", async () => {
    const withReceipts = await loadJumpData(await fixtureClient(), 1);
    expect(withReceipts.products.length).toBeGreaterThan(0);
    expect(withReceipts.payees.length).toBeGreaterThan(0);
    const basic = await loadJumpData(await basicFixtureClient(), 0);
    expect(basic.products.length).toBe(0);
    expect(basic.accounts.length).toBeGreaterThan(0);
  });

  it("opens the picked entry with Enter and closes", async () => {
    const client = await fixtureClient();
    const host = document.createElement("div");
    document.body.append(host);
    const opened: Route[] = [];
    let closed = 0;
    try {
      render(
        <JumpDialog client={client} revision={-1} minor={1} reviewOffered={false} onOpen={(route) => opened.push(route)} onClose={() => closed++} />,
        host,
      );
      const input = await until(() => host.querySelector<HTMLInputElement>("#jump-search"), "the search field");
      await until(() => host.querySelectorAll("#jump-options [role=option]").length > 10, "the names");
      input.value = "cafe lu";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await until(() => host.querySelectorAll("#jump-options [role=option]").length === 1, "one match");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      expect(closed).toBe(1);
      expect(opened.length).toBe(1);
      expect(opened[0]!.view).toBe("payees");
    } finally {
      render(null, host);
      host.remove();
    }
  });
});
