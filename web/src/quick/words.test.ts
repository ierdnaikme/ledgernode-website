import { fixtureClient12 } from "../reports/fixture";
import { describe, expect, it } from "../test/runner";
import { type Choices, type EntryDraft, emptyDraft, loadChoices } from "../entry/entryModel";
import { splitTemplate } from "../i18n/i18n";
import {
  type Slot,
  changedSlots,
  createOptionId,
  isCrossCurrency,
  matchPayees,
  nextSlot,
  optionsFor,
  payeeText,
  previousSlot,
  skipAfterPayee,
  slotOfField,
  slotOfReason,
  slotsFor,
  splitOptionId,
  wordText,
} from "./words";

// mirror-1.2.json's rows (see entry/entryModel.test.ts).
const current = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2";
const savings = "0A112BD6-C903-4135-9F01-B31AEEC0E050";
const wallet = "52967931-2CF4-4635-B0C4-19307CF80493"; // RON
const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const dining = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78";
const supermarketAlfa = "1B676976-85C5-4E10-AD95-8673FF4B024F";
const holiday = "484C4459-1BA7-44A0-82B0-E7D21CF41727";

async function fixtureChoices(): Promise<Choices> {
  const client = await fixtureClient12();

  return loadChoices((sql, params) => client.queryObjects(sql, params));
}

const today = "2026-11-10";
const ctx = { today, locale: "en" };

function draft(over: Partial<EntryDraft> = {}): EntryDraft {
  return {
    type: "expense",
    date: "2026-11-09",
    accountId: current,
    payee: { kind: "none" },
    categoryId: groceries,
    split: [],
    amount: "12.50",
    toAccountId: null,
    toAmount: "",
    note: "",
    tagIds: [],
    ...over,
  };
}

describe("the sentence's words", () => {
  it("has each type's slots, in the template's order", () => {
    expect(slotsFor("expense", false)).toEqual(["payee", "category", "account", "date"]);
    expect(slotsFor("income", false)).toEqual(["payee", "category", "account", "date"]);
    expect(slotsFor("refund", false)).toEqual(["payee", "category", "account", "date"]);
    expect(slotsFor("transfer", false)).toEqual(["account", "toAccount", "date"]);
  });

  it("adds the amount received to a transfer between two currencies", async () => {
    const choices = await fixtureChoices();
    expect(slotsFor("transfer", true)).toEqual(["account", "toAccount", "toAmount", "date"]);
    expect(isCrossCurrency(draft({ type: "transfer", toAccountId: wallet }), choices)).toBe(true);
    expect(isCrossCurrency(draft({ type: "transfer", toAccountId: savings }), choices)).toBe(false);
    expect(isCrossCurrency(draft({ type: "transfer", toAccountId: null }), choices)).toBe(false);
    expect(isCrossCurrency(draft(), choices)).toBe(false);
  });

  it("follows a translation's order and fails loudly on a missing slot (T8)", () => {
    const reordered = splitTemplate("x", "on {date} from {account} to {toAccount}", ["account", "toAccount", "date"]);
    expect(reordered.filter((p) => p.kind === "slot").map((p) => p.name)).toEqual(["date", "account", "toAccount"]);
    expect(() => splitTemplate("x", "from {account} on {date}", ["account", "toAccount", "date"])).toThrow("missing slot toAccount");
  });

  it("moves next and back, passing over skipped words", () => {
    const slots = slotsFor("expense", false);
    expect(nextSlot(slots, null)).toBe("payee");
    expect(nextSlot(slots, "payee")).toBe("category");
    expect(nextSlot(slots, "payee", new Set<Slot>(["category"]))).toBe("account");
    expect(nextSlot(slots, "date")).toBe(null);
    expect(previousSlot(slots, "payee")).toBe(null);
    expect(previousSlot(slots, "account")).toBe("category");
    expect(previousSlot(slots, "account", new Set<Slot>(["category"]))).toBe("payee");
  });

  it("skips the category after a payee whose last category was filled in (W12)", async () => {
    const choices = await fixtureChoices();
    const filled = draft({ payee: { kind: "existing", id: supermarketAlfa }, categoryId: groceries });
    expect([...skipAfterPayee(filled, choices)]).toEqual(["category"]);
    expect([...skipAfterPayee({ ...filled, categoryId: dining }, choices)]).toEqual([]);
    expect([...skipAfterPayee({ ...filled, payee: { kind: "none" } }, choices)]).toEqual([]);
    expect([...skipAfterPayee({ ...filled, categoryId: null }, choices)]).toEqual([]);
  });
});

describe("mapping fields and reasons to words", () => {
  it("maps every field", () => {
    expect(slotOfField("split")).toBe("category");
    expect(slotOfField("category")).toBe("category");
    expect(slotOfField("payee")).toBe("payee");
    expect(slotOfField("account")).toBe("account");
    expect(slotOfField("toAccount")).toBe("toAccount");
    expect(slotOfField("toAmount")).toBe("toAmount");
    expect(slotOfField("date")).toBe("date");
    expect(slotOfField("tags")).toBe("tags");
    expect(slotOfField("type")).toBe(null);
    expect(slotOfField("amount")).toBe(null);
    expect(slotOfField("note")).toBe(null);
  });

  it("maps every inbox reason that names a field", () => {
    expect(slotOfReason("category_unavailable")).toBe("category");
    expect(slotOfReason("account_unavailable")).toBe("account");
    expect(slotOfReason("currency_mismatch")).toBe("account");
    expect(slotOfReason("payee_unavailable")).toBe("payee");
    expect(slotOfReason("tag_unavailable")).toBe("tags");
    expect(slotOfReason("date_invalid")).toBe("date");
    expect(slotOfReason("text_invalid")).toBe("payee");
    expect(slotOfReason("unreadable")).toBe(null);
    expect(slotOfReason("toString")).toBe(null);
  });
});

describe("payees", () => {
  it("matches folded, at most eight, nothing for an empty text", async () => {
    const choices = await fixtureChoices();
    expect(matchPayees(choices.payees, "")).toEqual([]);
    expect(matchPayees(choices.payees, "  ")).toEqual([]);
    expect(matchPayees(choices.payees, "SUPERMARKET").map((p) => p.id)).toContain(supermarketAlfa);
    expect(matchPayees(choices.payees, "e").length < 9).toBe(true);
  });

  it("reads a payee draft as text", async () => {
    const choices = await fixtureChoices();
    expect(payeeText({ kind: "none" }, choices.payees)).toBe("");
    expect(payeeText({ kind: "new", name: "Corner shop" }, choices.payees)).toBe("Corner shop");
    expect(payeeText({ kind: "existing", id: supermarketAlfa }, choices.payees)).toBe("Supermarket Alfa");
    expect(payeeText({ kind: "existing", id: "gone" }, choices.payees)).toBe("");
  });
});

describe("what changed", () => {
  it("marks no word for an equal draft, or one that differs only in the amount or the type", async () => {
    const choices = await fixtureChoices();
    const before = draft();
    expect([...changedSlots(before, before, choices)]).toEqual([]);
    expect([...changedSlots(before, { ...before, amount: "13.00" }, choices)]).toEqual([]);
  });

  it("marks the date, account and tags groups' words", async () => {
    const choices = await fixtureChoices();
    const before = draft();
    expect([...changedSlots(before, { ...before, date: "2026-11-08" }, choices)]).toEqual(["date"]);
    expect([...changedSlots(before, { ...before, accountId: savings }, choices)]).toEqual(["account"]);
    expect([...changedSlots(before, { ...before, tagIds: [holiday] }, choices)]).toEqual(["tags"]);
    expect([...changedSlots(before, { ...before, note: "later" }, choices)]).toEqual([]);
  });

  it("splits the money group into its words", async () => {
    const choices = await fixtureChoices();
    const before = draft({ payee: { kind: "existing", id: supermarketAlfa } });
    expect([...changedSlots(before, { ...before, categoryId: dining }, choices)]).toEqual(["category"]);
    expect([...changedSlots(before, { ...before, payee: { kind: "new", name: "Corner shop" } }, choices)]).toEqual(["payee"]);
    expect([...changedSlots(before, { ...before, categoryId: null, split: [{ categoryId: groceries, amount: "12.50", note: "" }] }, choices)]).toEqual(["category"]);
    const transfer = draft({ type: "transfer", categoryId: null, toAccountId: wallet, toAmount: "60" });
    expect([...changedSlots(transfer, { ...transfer, toAmount: "61" }, choices)]).toEqual(["toAmount"]);
    expect([...changedSlots(transfer, { ...transfer, toAccountId: savings, toAmount: "" }, choices)].sort()).toEqual(["toAccount", "toAmount"]);
  });
});

describe("the words' text", () => {
  it("shows each word's value, a split and an empty word", async () => {
    const choices = await fixtureChoices();
    const d = draft({ payee: { kind: "existing", id: supermarketAlfa }, tagIds: [holiday] });
    expect(wordText("payee", d, choices, ctx)).toBe("Supermarket Alfa");
    expect(wordText("category", d, choices, ctx)).toBe("Groceries");
    expect(wordText("account", d, choices, ctx)).toBe(choices.accounts.find((a) => a.id === current)!.name);
    expect(wordText("date", { ...d, date: today }, choices, ctx)).toBe("Today");
    expect(wordText("date", { ...d, date: "2026-11-09" }, choices, ctx)).toBe("Yesterday");
    expect(wordText("date", { ...d, date: "2026-11-08" }, choices, ctx)).toBe("Nov 8, 2026");
    expect(wordText("tags", d, choices, ctx)).toBe(choices.tags.find((x) => x.id === holiday)!.name);
    expect(wordText("payee", draft(), choices, ctx)).toBe("");
    expect(wordText("category", draft({ categoryId: null }), choices, ctx)).toBe("");
    const leg = { categoryId: groceries, amount: "1", note: "" };
    expect(wordText("category", draft({ categoryId: null, split: [leg, { ...leg, categoryId: dining }, leg] }), choices, ctx)).toBe("Split · 3 parts");
    expect(wordText("toAmount", draft({ toAmount: " 60 " }), choices, ctx)).toBe("60");
  });
});

describe("the words' options", () => {
  it("offers the type's categories with their tint, and a split for expense and income only", async () => {
    const choices = await fixtureChoices();
    const expense = optionsFor("category", draft(), choices, ctx);
    expect(expense.some((o) => o.id === groceries)).toBe(true);
    expect(expense[expense.length - 1]!.id).toBe(splitOptionId);
    expect(optionsFor("category", draft({ type: "income" }), choices, ctx)[0]!.id === splitOptionId).toBe(false);
    expect(optionsFor("category", draft({ type: "income" }), choices, ctx).some((o) => o.id === splitOptionId)).toBe(true);
    expect(optionsFor("category", draft({ type: "refund" }), choices, ctx).some((o) => o.id === splitOptionId)).toBe(false);
    expect(optionsFor("category", draft({ type: "transfer" }), choices, ctx)).toEqual([]);
    expect(optionsFor("category", draft(), choices, { ...ctx, query: "groc" }).map((o) => o.id)).toEqual([groceries]);
  });

  it("filters the categories by their folded name", async () => {
    const choices = await fixtureChoices();
    const ids = optionsFor("category", draft(), choices, { ...ctx, query: "DINING" }).map((o) => o.id);
    expect(ids).toContain(dining);
    expect(ids).toEqual(ids.filter((id) => id !== groceries));
  });

  it("offers payees and a create row for a name that matches none exactly", async () => {
    const choices = await fixtureChoices();
    expect(optionsFor("payee", draft(), choices, ctx).length < 9).toBe(true);
    const typed = optionsFor("payee", draft(), choices, { ...ctx, query: "Corner shop" });
    expect(typed.map((o) => o.id)).toEqual([createOptionId]);
    expect(typed[0]!.create).toBe(true);
    expect(typed[0]!.label).toBe("Create “Corner shop”");
    const exact = optionsFor("payee", draft(), choices, { ...ctx, query: "supermarket alfa" });
    expect(exact.some((o) => o.id === createOptionId)).toBe(false);
    expect(exact.some((o) => o.id === supermarketAlfa)).toBe(true);
  });

  it("offers accounts of the locked currency only, with the currency as meta", async () => {
    const choices = await fixtureChoices();
    const all = optionsFor("account", draft(), choices, ctx);
    expect(all.map((o) => o.id)).toEqual([current, savings, wallet]);
    expect(all.find((o) => o.id === wallet)!.meta).toBe("RON");
    const locked = optionsFor("account", draft(), choices, { ...ctx, lockedCurrency: "RON" });
    expect(locked.map((o) => o.id)).toEqual([wallet]);
  });

  it("offers to-accounts without the source account, and never a type's own filter for the source", async () => {
    const choices = await fixtureChoices();
    const d = draft({ type: "transfer", categoryId: null });
    expect(optionsFor("toAccount", d, choices, ctx).map((o) => o.id)).toEqual([savings, wallet]);
    expect(optionsFor("account", { ...d, toAccountId: savings }, choices, ctx).map((o) => o.id)).toEqual([current, wallet]);
    expect(optionsFor("toAmount", d, choices, ctx)).toEqual([]);
  });

  it("offers today, yesterday and the five days before", async () => {
    const choices = await fixtureChoices();
    const dates = optionsFor("date", draft(), choices, ctx);
    expect(dates.map((o) => o.id)).toEqual(["2026-11-10", "2026-11-09", "2026-11-08", "2026-11-07", "2026-11-06", "2026-11-05", "2026-11-04"]);
    expect(dates[0]!.label).toBe("Today");
    expect(dates[1]!.label).toBe("Yesterday");
    expect(dates[2]!.label).toBe("Nov 8, 2026");
    const crossing = optionsFor("date", draft(), choices, { ...ctx, today: "2026-03-02" });
    expect(crossing[2]!.id).toBe("2026-02-28");
  });

  it("offers the tags, filtered", async () => {
    const choices = await fixtureChoices();
    const all = optionsFor("tags", draft(), choices, ctx);
    expect(all.length).toBe(choices.tags.length);
    expect(all.map((o) => o.id)).toContain(holiday);
    const name = choices.tags.find((x) => x.id === holiday)!.name;
    expect(optionsFor("tags", draft(), choices, { ...ctx, query: name.slice(0, 3).toUpperCase() }).map((o) => o.id)).toContain(holiday);
    expect(emptyDraft("expense", choices, today).accountId).toBe(current);
  });
});
