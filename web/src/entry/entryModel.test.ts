import vectors from "../../../spec/vectors/proposal-v1.json";
import { fixtureClient12, fixtureClient13 } from "../reports/fixture";
import { describe, expect, it } from "../test/runner";
import { type Proposal, decodeProposal, proposalText } from "../spec/proposal";
import { utf8 } from "../crypto/bytes";
import {
  type AccountChoice,
  type Choices,
  type EntryDraft,
  accountsFor,
  buildProposal,
  categoriesFor,
  emptyDraft,
  loadChoices,
  localToday,
  prefill,
  suggestCategory,
} from "./entryModel";

// mirror-1.2.json's rows.
const current = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2";
const savings = "0A112BD6-C903-4135-9F01-B31AEEC0E050";
const wallet = "52967931-2CF4-4635-B0C4-19307CF80493"; // RON
const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const dining = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78";
const salary = "7CEFDA1F-8773-4E25-9AF4-D0D3D1493B55";
const uncategorizedExpense = "D70604DE-89C7-4500-8CB8-5A2552658A89";
const supermarketAlfa = "1B676976-85C5-4E10-AD95-8673FF4B024F";
const oldBakery = "34CD3930-BEB3-4719-820C-B149E5D3490E"; // merged into a merged payee
const boulangerie = "757461E8-8773-4BD8-8E2F-D0BD6A149CEE";
const holiday = "484C4459-1BA7-44A0-82B0-E7D21CF41727";

async function fixtureChoices(): Promise<Choices> {
  const client = await fixtureClient12();

  return loadChoices((sql, params) => client.queryObjects(sql, params));
}

const today = "2026-11-10";

function draft(over: Partial<EntryDraft>): EntryDraft {
  return {
    type: "expense",
    date: "2026-11-09",
    accountId: current,
    payee: { kind: "none" },
    categoryId: groceries,
    split: [],
    amount: "12,50",
    toAccountId: null,
    toAmount: "",
    note: "",
    tagIds: [],
    ...over,
  };
}

function ok(result: ReturnType<typeof buildProposal>): Proposal {
  if (!result.ok) {
    throw new Error(`refused: ${result.field} ${result.message}`);
  }

  return result.proposal;
}

describe("the choices, from the mirror", () => {
  it("lists active accounts with the default first, and the type's categories with Uncategorized last", async () => {
    const choices = await fixtureChoices();
    expect(accountsFor("expense", choices).map((a) => a.id)).toEqual([current, savings, wallet]);
    const expense = categoriesFor("expense", choices);
    expect(expense.every((c) => c.kind === "expense")).toBe(true);
    expect(expense[expense.length - 1]!.id).toBe(uncategorizedExpense);
    expect(categoriesFor("refund", choices)).toEqual(expense);
    expect(categoriesFor("income", choices).some((c) => c.id === salary)).toBe(true);
    expect(categoriesFor("transfer", choices)).toEqual([]);
  });

  it("offers active payees and resolves a merged payee through a chain of merges", async () => {
    const choices = await fixtureChoices();
    expect(choices.payees.some((p) => p.id === oldBakery)).toBe(false);
    expect(choices.payeeTargets.get(oldBakery)).toBe(boulangerie);
    expect(choices.payeeTargets.get(boulangerie)).toBe(boulangerie);
    expect(choices.tags.map((tag) => tag.id).includes(holiday)).toBe(true);
  });

  it("suggests the category of the payee's newest unsplit transaction of the same type (W12)", async () => {
    const choices = await fixtureChoices();
    // Supermarket Alfa's newest expense is a split (no category); the one before it is Groceries.
    expect(suggestCategory(supermarketAlfa, "expense", choices)).toBe(groceries);
    expect(suggestCategory(supermarketAlfa, "income", choices)).toBe(null);
    expect(suggestCategory("NOT-A-PAYEE", "expense", choices)).toBe(null);
  });
});

describe("building a proposal: each type", () => {
  it("an expense with a new payee, its note trimmed and NFC", async () => {
    const choices = await fixtureChoices();
    const p = ok(buildProposal(draft({ payee: { kind: "new", name: "  Café Nou " }, note: " beans " }), choices, today));
    expect(p.transaction).toEqual({
      account_id: current,
      amount_minor: 1250,
      category_id: groceries,
      currency: "EUR",
      note: "beans",
      payee_id: null,
      payee_name: "Café Nou",
      split_legs: [],
      tag_ids: [],
      to_account_id: null,
      to_amount_minor: null,
      to_currency: null,
      transaction_date: "2026-11-09",
      type: "expense",
    });
  });

  it("an income, a refund and an existing merged payee resolved to its target", async () => {
    const choices = await fixtureChoices();
    expect(ok(buildProposal(draft({ type: "income", categoryId: salary, amount: "3.500" }), choices, today)).transaction.amount_minor).toBe(350000);
    expect(ok(buildProposal(draft({ type: "refund", categoryId: dining }), choices, today)).transaction.type).toBe("refund");
    expect(ok(buildProposal(draft({ payee: { kind: "existing", id: oldBakery } }), choices, today)).transaction.payee_id).toBe(boulangerie);
  });

  it("a split: legs that add up, each with its own category", async () => {
    const choices = await fixtureChoices();
    const split = [
      { categoryId: groceries, amount: "9", note: "" },
      { categoryId: dining, amount: "3,50", note: "coffee" },
    ];
    const p = ok(buildProposal(draft({ categoryId: null, split }), choices, today));
    expect(p.transaction.split_legs).toEqual([
      { amount_minor: 900, category_id: groceries, note: null },
      { amount_minor: 350, category_id: dining, note: "coffee" },
    ]);
    expect(p.transaction.category_id).toBe(null);
    const uneven = buildProposal(draft({ categoryId: null, split: [split[0]!, { ...split[1]!, amount: "3" }] }), choices, today);
    expect(uneven.ok ? "" : uneven.message).toBe("entry.error.splitSum");
    const repeated = buildProposal(draft({ categoryId: null, split: [split[0]!, { ...split[1]!, categoryId: groceries }] }), choices, today);
    expect(repeated.ok ? "" : `${repeated.message} ${String(repeated.leg)}`).toBe("entry.error.splitCategory 1");
    const one = buildProposal(draft({ categoryId: null, split: [split[0]!] }), choices, today);
    expect(one.ok ? "" : one.message).toBe("entry.error.splitCount");
    const refund = buildProposal(draft({ type: "refund", split }), choices, today);
    expect(refund.ok ? "" : refund.message).toBe("entry.error.splitRefund");
  });

  it("a same-currency transfer carries the amount twice; a cross-currency one asks for the second", async () => {
    const choices = await fixtureChoices();
    const same = ok(buildProposal(draft({ type: "transfer", categoryId: null, toAccountId: savings, amount: "100" }), choices, today));
    expect([same.transaction.to_amount_minor, same.transaction.to_currency, same.transaction.category_id]).toEqual([10000, "EUR", null]);
    const missing = buildProposal(draft({ type: "transfer", categoryId: null, toAccountId: wallet, amount: "100" }), choices, today);
    expect(missing.ok ? "" : missing.field).toBe("toAmount");
    const cross = ok(buildProposal(draft({ type: "transfer", categoryId: null, toAccountId: wallet, amount: "100", toAmount: "497,85" }), choices, today));
    expect([cross.transaction.to_amount_minor, cross.transaction.to_currency]).toEqual([49785, "RON"]);
    const self = buildProposal(draft({ type: "transfer", categoryId: null, toAccountId: current }), choices, today);
    expect(self.ok ? "" : self.field).toBe("toAccount");
    // A payee chosen before switching to a transfer is not sent.
    const withPayee = ok(buildProposal(draft({ type: "transfer", categoryId: null, toAccountId: savings, payee: { kind: "new", name: "X" } }), choices, today));
    expect(withPayee.transaction.payee_name).toBe(null);
  });
});

describe("the checks before sending", () => {
  const account = (over: Partial<AccountChoice>): AccountChoice => ({
    id: "A",
    name: "A",
    type: "checking",
    currency: "EUR",
    isDefault: false,
    balanceStartDate: "2025-01-01",
    ...over,
  });
  const synthetic: Choices = {
    accounts: [account({ id: "HOUSE", name: "House", type: "property" }), account({ id: "MAIN", isDefault: true }), account({ id: "LATE", balanceStartDate: "2026-11-01" })],
    categories: [{ id: "FOOD", name: "Food", kind: "expense", systemRole: null, tint: null, icon: null }],
    payees: [],
    tags: [{ id: "T1", name: "One" }],
    payeeTargets: new Map(),
    lastCategories: new Map(),
  };
  const base = (over: Partial<EntryDraft>): EntryDraft => draft({ accountId: "MAIN", categoryId: "FOOD", ...over });
  const refused = (over: Partial<EntryDraft>): string => {
    const result = buildProposal(base(over), synthetic, today);

    return result.ok ? "accepted" : `${result.field}: ${result.message}`;
  };

  it("refuses an archived account (not in the list) and a property account for an expense, and takes it for a transfer", () => {
    expect(accountsFor("expense", synthetic).map((a) => a.id)).toEqual(["HOUSE", "MAIN", "LATE"].filter((id) => id !== "HOUSE"));
    expect(accountsFor("transfer", synthetic).some((a) => a.id === "HOUSE")).toBe(true);
    expect(refused({ accountId: "ARCHIVED" })).toBe("account: entry.error.account");
    expect(refused({ accountId: "HOUSE" })).toBe("account: entry.error.account");
    expect(refused({ type: "transfer", categoryId: null, toAccountId: "HOUSE" })).toBe("accepted");
  });

  it("refuses a date after today, an impossible date, and one before an account's balance start date", () => {
    expect(refused({ date: "2026-11-11" })).toBe("date: entry.error.dateFuture");
    expect(refused({ date: "2026-02-30" })).toBe("date: entry.error.date");
    expect(refused({ accountId: "LATE", date: "2026-10-31" })).toBe("date: entry.error.dateBeforeStart");
    expect(refused({ type: "transfer", categoryId: null, toAccountId: "LATE", date: "2026-10-31" })).toBe("date: entry.error.dateBeforeStart");
    expect(refused({ accountId: "LATE", date: "2026-11-01" })).toBe("accepted");
  });

  it("refuses a bad amount, a missing category, an unknown tag and a payee that no longer exists", () => {
    expect(refused({ amount: "0" })).toBe("amount: entry.error.amount");
    expect(refused({ amount: "1,234" })).toBe("accepted"); // a thousands separator, as on the phone
    expect(refused({ amount: "1,2345" })).toBe("amount: entry.error.amount");
    expect(refused({ categoryId: null })).toBe("category: entry.error.category");
    expect(refused({ type: "income", categoryId: "FOOD" })).toBe("category: entry.error.category");
    expect(refused({ tagIds: ["T1", "T1"] })).toBe("tags: entry.error.tags");
    expect(refused({ tagIds: ["GONE"] })).toBe("tags: entry.error.tags");
    expect(refused({ payee: { kind: "existing", id: "GONE" } })).toBe("payee: entry.error.payee");
  });

  it("refuses text the phone would refuse, and sends an empty note as null", () => {
    expect(refused({ note: "a‮b" })).toBe("note: entry.error.note");
    expect(refused({ note: "a‏b" })).toBe("note: entry.error.note");
    expect(refused({ note: "x".repeat(401) })).toBe("note: entry.error.note");
    expect(refused({ payee: { kind: "new", name: "y".repeat(201) } })).toBe("payee: entry.error.payeeName");
    expect(refused({ payee: { kind: "new", name: "a\u0007" } })).toBe("payee: entry.error.payeeName");
    const result = buildProposal(base({ note: "   " }), synthetic, today);
    expect(result.ok && result.proposal.transaction.note).toBe(null);
    expect(refused({ note: "❤️ 👨‍👩‍👧" })).toBe("accepted");
  });

  it("starts an empty draft on today and the default account", () => {
    const empty = emptyDraft("expense", synthetic, today);
    expect([empty.date, empty.accountId, empty.payee.kind]).toEqual([today, "MAIN", "none"]);
    expect(localToday(new Date(2026, 0, 5))).toBe("2026-01-05");
  });
});

describe("prefill", () => {
  it("rebuilds every valid proposal-v1.json case byte for byte", async () => {
    const fixture = await fixtureChoices();
    let rebuilt = 0;
    for (const c of vectors.cases) {
      if (c.expect.ok !== true || c.expect.canonical !== true) {
        continue;
      }
      const proposal = decodeProposal(utf8(c.input));
      const t = proposal.transaction;
      // The vectors name rows the fixture does not have (twenty categories and tags, a 128-byte payee ID), dates before
      // its balance start dates and a RON transfer into its EUR savings account, so the choices
      // here admit every row the case names, as the case names it.
      const choices: Choices = {
        ...fixture,
        accounts: fixture.accounts.map((a) => ({
          ...a,
          balanceStartDate: "0001-01-01",
          ...(a.id === t.to_account_id && t.to_currency !== null ? { currency: t.to_currency } : {}),
        })),
        categories: [
          ...fixture.categories,
          ...[t.category_id, ...t.split_legs.map((l) => l.category_id)]
            .filter((id): id is string => id !== null && !fixture.categories.some((x) => x.id === id))
            .map((id) => ({ id, name: id, kind: t.type === "income" ? "income" : "expense", systemRole: null, tint: null, icon: null })),
        ],
        tags: [...fixture.tags, ...t.tag_ids.filter((id) => !fixture.tags.some((x) => x.id === id)).map((id) => ({ id, name: id }))],
        payees: [
          ...fixture.payees,
          ...(t.payee_id !== null && !fixture.payees.some((p) => p.id === t.payee_id) ? [{ id: t.payee_id, name: t.payee_id }] : []),
        ],
        payeeTargets: new Map([...fixture.payeeTargets, ...(t.payee_id !== null && !fixture.payeeTargets.has(t.payee_id) ? [[t.payee_id, t.payee_id] as const] : [])]),
      };
      const result = buildProposal(prefill(proposal, choices), choices, today);
      if (!result.ok) {
        throw new Error(`${c.name}: refused at ${result.field} (${result.message})`);
      }
      const text = proposalText(result.proposal);
      // The form trims what it sends, as the phone does when it saves.
      const want = c.name === "valid-trailing-whitespace" ? proposalText(trimmed(proposal)) : c.input;
      if (text !== want) {
        throw new Error(`${c.name}: rebuilt\n${text}\nwant\n${want}`);
      }
      rebuilt++;
    }
    expect(rebuilt >= 15).toBe(true);
  });
});

function trimmed(p: Proposal): Proposal {
  const trim = (s: string | null): string | null => (s === null ? null : s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""));
  const t = p.transaction;

  return { ...p, transaction: { ...t, note: trim(t.note), payee_name: trim(t.payee_name), split_legs: t.split_legs.map((l) => ({ ...l, note: trim(l.note) })) } };
}

describe("CategoryChoice marks (QD10)", () => {
  it("reads tint and icon from mirror-1.3.json", async () => {
    const client = await fixtureClient13();
    const choices = await loadChoices((sql, params) => client.queryObjects(sql, params));
    const marks = (id: string) => {
      const c = choices.categories.find((x) => x.id === id);

      return { tint: c?.tint, icon: c?.icon };
    };
    expect(marks("6DDA1338-3695-4A38-AEDB-689CDB2FD6A9")).toEqual({ tint: "green", icon: "cart.fill" });
    expect(marks("7CEFDA1F-8773-4E25-9AF4-D0D3D1493B55")).toEqual({ tint: "mint", icon: "creditcard.fill" });
    expect(marks("172C323A-EB13-437A-A197-C5973C64D4C6")).toEqual({ tint: null, icon: null });
  });

  it("reads an unknown tint or icon as null and still loads", async () => {
    const client = await fixtureClient13();
    const choices = await loadChoices(async (sql, params) => {
      const rows = await client.queryObjects(sql, params);

      return sql.includes("FROM categories") ? rows.map((r) => ({ ...r, tint_name: "chartreuse", icon_name: "no.such.icon" })) : rows;
    });
    expect(choices.categories.length).toBeGreaterThan(0);
    expect(choices.categories.every((c) => c.tint === null && c.icon === null)).toBe(true);
  });
});
