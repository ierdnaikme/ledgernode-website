import vectors from "../../../spec/vectors/proposal-changes-v1.json";
import { utf8 } from "../crypto/bytes";
import { type Choices, type EntryDraft, loadChoices, localToday } from "../entry/entryModel";
import { decimalString } from "../i18n/format";
import { type MirrorRow } from "../inbox/changes";
import { fixtureClient13 } from "../reports/fixture";
import { type Fields, decodeChange, encodeChange, updateText } from "../spec/changes";
import { minorUnitExponent } from "../spec/exponents";
import { describe, expect, it } from "../test/runner";
import { buildChange, draftFromRow } from "./editModel";
import { type RowFacts, eligibility, loadRowFacts, typeChangeAllowed, typesFor } from "./eligibility";
import { allGroups, baseFromRow, changedGroups } from "./groups";

// mirror-1.2/1.3 rows.
const current = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2";
const savings = "0A112BD6-C903-4135-9F01-B31AEEC0E050";
const wallet = "52967931-2CF4-4635-B0C4-19307CF80493"; // RON
const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const dining = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78";
const supermarketAlfa = "1B676976-85C5-4E10-AD95-8673FF4B024F";
const oldBakery = "34CD3930-BEB3-4719-820C-B149E5D3490E"; // merged into a merged payee
const boulangerie = "757461E8-8773-4BD8-8E2F-D0BD6A149CEE";
const holiday = "484C4459-1BA7-44A0-82B0-E7D21CF41727";
const receipted = "612EFDFE-1AA3-4C40-BDA5-5752B7B2364D";
const withRefund = "18D98D52-93C4-4442-9216-D589934B5D50";
const refund = "AC4E756B-4F94-4856-B466-C8FFB5E73BD7";
const transfer = "862458C9-F7A1-4BB0-833F-D006FAC25BAA";
const today = "2026-11-10";

let choices13: Promise<Choices> | undefined;
async function choices(): Promise<Choices> {
  choices13 ??= fixtureClient13().then((client) => loadChoices((sql, params) => client.queryObjects(sql, params)));

  return choices13;
}

function plainRow(over: Partial<MirrorRow["transaction"]> = {}, legs: MirrorRow["legs"] = [], tagIds: string[] = []): MirrorRow {
  return {
    transaction: {
      id: "1F2C31A4-7809-48DC-A7EA-E1DE5A101650", type: "expense", transaction_date: "2026-11-01", amount_minor: 1250, currency: "EUR",
      account_id: current, to_account_id: null, to_amount_minor: null, to_currency: null, category_id: groceries, payee_id: null, note: null,
      semantic_revision: 3, ...over,
    },
    legs,
    tagIds,
  };
}

function facts(over: Partial<RowFacts> = {}, row: MirrorRow = plainRow()): RowFacts {
  return { row, accountArchived: false, hasReceipt: false, linkedTransactionId: null, linkedRefunds: 0, ...over };
}

const oneChange = (r: ReturnType<typeof buildChange>): Fields => {
  if (!r.ok || r.change.type !== "update") {
    throw new Error(`want an update, got ${JSON.stringify(r)}`);
  }

  return r.change.update.changes;
};

async function edit(row: MirrorRow, change: (d: EntryDraft) => EntryDraft, limits?: Parameters<typeof buildChange>[5]): Promise<ReturnType<typeof buildChange>> {
  const c = await choices();
  const original = draftFromRow(row, c);

  return buildChange(row, original, change(original), c, today, limits);
}

describe("groups", () => {
  it("names the five groups", () => {
    expect(allGroups.join(",")).toBe("date,account,money,note,tags");
  });

  it("finds each group's difference, and none when nothing changed", async () => {
    const c = await choices();
    const row = plainRow({ note: "Lunch", payee_id: supermarketAlfa }, [], [holiday]);
    const base = draftFromRow(row, c);
    expect(changedGroups(base, base, c).size).toBe(0);
    const group = (d: EntryDraft): string => [...changedGroups(base, d, c)].join(",");
    expect(group({ ...base, date: "2026-11-02" })).toBe("date");
    expect(group({ ...base, accountId: savings })).toBe("account");
    expect(group({ ...base, categoryId: dining })).toBe("money");
    expect(group({ ...base, amount: "13" })).toBe("money");
    expect(group({ ...base, payee: { kind: "none" } })).toBe("money");
    expect(group({ ...base, note: "Lunch with Ana" })).toBe("note");
    expect(group({ ...base, tagIds: [] })).toBe("tags");
    expect(group({ ...base, date: "2026-11-02", note: "x" })).toBe("date,note");
  });

  it("compares text as sent, amounts as minor units and tags as a set", async () => {
    const c = await choices();
    const row = plainRow({ note: "Café" }, [], [holiday, "55429704-093B-4190-9B49-2D0CF5CC1C2E"]);
    const base = draftFromRow(row, c);
    const same = { ...base, note: " Café ", amount: "12,50", tagIds: ["55429704-093B-4190-9B49-2D0CF5CC1C2E", holiday] };
    expect(changedGroups(base, same, c).size).toBe(0);
  });

  it("reads base from the row: payee IDs as stored, not resolved", async () => {
    const row = plainRow({ payee_id: oldBakery, note: "n" }, [{ amount_minor: 1, category_id: groceries, note: null }], [holiday]);
    const base = baseFromRow(row, ["money", "note", "tags", "date", "account"]);
    expect(base.money?.payee_id).toBe(oldBakery);
    expect(base.money?.payee_name).toBe(null);
    expect(base.money?.split_legs.length).toBe(1);
    expect(base.note?.note).toBe("n");
    expect(base.tags?.join(",")).toBe(holiday);
    expect(base.date).toBe("2026-11-01");
    expect(base.account?.account_id).toBe(current);
    expect(Object.keys(baseFromRow(row, ["note"])).join(",")).toBe("note");
  });
});

describe("the edit model", () => {
  it("a recategorization sends only the money group", async () => {
    const r = await edit(plainRow({ note: "keep" }, [], [holiday]), (d) => ({ ...d, categoryId: dining }));
    const changes = oneChange(r);
    expect(Object.keys(changes).join(",")).toBe("money");
    expect(changes.money?.category_id).toBe(dining);
    if (r.ok && r.change.type === "update") {
      expect(Object.keys(r.change.update.base).join(",")).toBe("money");
      expect(r.change.update.base_semantic_revision).toBe(3);
    }
  });

  it("a note change on a row with an over-long existing note passes", async () => {
    const long = "x".repeat(500);
    const row = plainRow({ note: long, category_id: groceries });
    const noteOnly = await edit(row, (d) => ({ ...d, date: "2026-11-02" }));
    expect(Object.keys(oneChange(noteOnly)).join(",")).toBe("date");
    const recategorized = await edit(row, (d) => ({ ...d, categoryId: dining }));
    expect(Object.keys(oneChange(recategorized)).join(",")).toBe("money");
    // Changing the note itself is checked: a new note of 500 characters is refused.
    const tooLong = await edit(row, (d) => ({ ...d, note: "y".repeat(500) }));
    expect(tooLong.ok).toBe(false);
    const shorter = await edit(row, (d) => ({ ...d, note: "short" }));
    expect(oneChange(shorter).note?.note).toBe("short");
  });

  it("does not check tags that were archived since, when the tags are unchanged", async () => {
    const r = await edit(plainRow({}, [], ["gone-tag"]), (d) => ({ ...d, note: "n" }));
    expect(Object.keys(oneChange(r)).join(",")).toBe("note");
    const touched = await edit(plainRow({}, [], ["gone-tag"]), (d) => ({ ...d, tagIds: ["gone-tag", holiday] }));
    expect(touched.ok).toBe(false);
  });

  it("a type change to transfer is impossible; between the other three it works", async () => {
    expect(typesFor("expense").join(",")).toBe("expense,income,refund");
    expect(typesFor("transfer").join(",")).toBe("transfer");
    expect(typeChangeAllowed("expense", "transfer")).toBe(false);
    expect(typeChangeAllowed("transfer", "expense")).toBe(false);
    expect(typeChangeAllowed("expense", "refund")).toBe(true);
    const toTransfer = await edit(plainRow(), (d) => ({ ...d, type: "transfer", toAccountId: savings }));
    expect(toTransfer.ok ? "" : toTransfer.message).toBe("edit.error.typeChange");
    const c = await choices();
    const income = await edit(plainRow(), (d) => ({ ...d, type: "income", categoryId: c.categories.find((x) => x.kind === "income")?.id ?? null }));
    expect(oneChange(income).money?.type).toBe("income");
    const row = plainRow({ type: "transfer", category_id: null, to_account_id: savings, to_amount_minor: 1250, to_currency: "EUR" });
    const out = await edit(row, (d) => ({ ...d, type: "expense" }));
    expect(out.ok ? "" : out.message).toBe("edit.error.typeChange");
  });

  it("refuses an edit that changes nothing, and honours the locks", async () => {
    const same = await edit(plainRow(), (d) => d);
    expect(same.ok ? "" : same.message).toBe("edit.error.noChange");
    const locked = { typeLocked: "edit.locked.receipt", currencyLocked: "edit.locked.receipt" } as const;
    const c = await choices();
    const typeOut = await edit(plainRow(), (d) => ({ ...d, type: "income", categoryId: c.categories.find((x) => x.kind === "income")?.id ?? null }), locked);
    expect(typeOut.ok ? "" : typeOut.message).toBe("edit.locked.receipt");
    const currencyOut = await edit(plainRow(), (d) => ({ ...d, accountId: wallet }), locked);
    expect(currencyOut.ok ? "" : currencyOut.message).toBe("edit.locked.receipt");
    const sameCurrency = await edit(plainRow(), (d) => ({ ...d, accountId: savings }), locked);
    expect(Object.keys(oneChange(sameCurrency)).join(",")).toBe("account");
  });

  it("builds a payee change from the resolved target and keeps base as stored", async () => {
    const c = await choices();
    const row = plainRow({ payee_id: oldBakery });
    const original = draftFromRow(row, c);
    expect(original.payee.kind === "existing" ? original.payee.id : "").toBe(boulangerie);
    // Only the note changes: the merged payee is not a change.
    const noteOnly = await edit(row, (d) => ({ ...d, note: "n" }));
    expect(Object.keys(oneChange(noteOnly)).join(",")).toBe("note");
    const money = await edit(row, (d) => ({ ...d, categoryId: dining }));
    expect(oneChange(money).money?.payee_id).toBe(boulangerie);
    if (money.ok && money.change.type === "update") {
      expect(money.change.update.base.money?.payee_id).toBe(oldBakery);
    }
  });

  it("refuses a change larger than 8 KiB", async () => {
    const c = await choices();
    const cats = c.categories.filter((x) => x.kind === "expense").slice(0, 5);
    const long = "\u20ac".repeat(400); // 1200 bytes each
    const legs = cats.map((cat, i) => ({ amount_minor: 250, category_id: cat.id, note: i < 2 ? long : null }));
    const row = plainRow({ category_id: null, amount_minor: 1250 }, legs);
    expect(eligibility(facts({}, row)).blocked).toBe(null);
    const grown = await edit(row, (d) => ({ ...d, split: d.split.map((leg) => ({ ...leg, note: long })) }));
    expect(grown.ok ? "ok" : grown.message).toBe("edit.error.tooLarge");
    const small = await edit(row, (d) => ({ ...d, note: "n" }));
    expect(small.ok).toBe(true);
  });
});

describe("eligibility", () => {
  it("allows an ordinary row", () => {
    const e = eligibility(facts());
    expect(e.blocked).toBe(null);
    expect(e.typeLocked).toBe(null);
    expect(e.currencyLocked).toBe(null);
  });

  it("blocks balance adjustments and opening balances", () => {
    for (const type of ["balance_adjustment", "opening_balance"]) {
      expect(eligibility(facts({}, plainRow({ type }))).blocked).toBe("edit.blocked.type");
    }
  });

  it("blocks a row on an archived account (trap 16)", () => {
    expect(eligibility(facts({ accountArchived: true })).blocked).toBe("edit.blocked.archived");
  });

  it("blocks a row whose currency or to_currency differs from its account's currency (F-10)", async () => {
    expect(eligibility(facts({ currencyMismatch: true })).blocked).toBe("edit.blocked.currency");

    const client = await fixtureClient13();
    const mismatchSource = async (sql: string, params?: Parameters<typeof client.queryObjects>[1]) => {
      if (sql.includes("SELECT id, currency FROM user_accounts")) {
        return [{ id: current, currency: "USD" }];
      }

      return client.queryObjects(sql, params);
    };
    const f1 = await loadRowFacts(mismatchSource, withRefund);
    expect(f1?.currencyMismatch).toBe(true);
    expect(eligibility(f1 as RowFacts).blocked).toBe("edit.blocked.currency");

    const mismatchDest = async (sql: string, params?: Parameters<typeof client.queryObjects>[1]) => {
      if (sql.includes("SELECT id, currency FROM user_accounts")) {
        return [
          { id: current, currency: "EUR" },
          { id: savings, currency: "JPY" },
        ];
      }

      return client.queryObjects(sql, params);
    };
    const f2 = await loadRowFacts(mismatchDest, transfer);
    expect(f2?.currencyMismatch).toBe(true);
    expect(eligibility(f2 as RowFacts).blocked).toBe("edit.blocked.currency");

    const real = await loadRowFacts((sql, params) => client.queryObjects(sql, params), transfer);
    expect(real?.currencyMismatch).toBe(false);
    expect(eligibility(real as RowFacts).blocked).toBe(null);
  });

  it("locks the type and currency of a receipted expense", () => {
    const e = eligibility(facts({ hasReceipt: true }));
    expect(e.blocked).toBe(null);
    expect(e.typeLocked).toBe("edit.locked.receipt");
    expect(e.currencyLocked).toBe("edit.locked.receipt");
  });

  it("locks the type of an expense with linked refunds and of a linked refund", () => {
    expect(eligibility(facts({ linkedRefunds: 2 })).typeLocked).toBe("edit.locked.refunds");
    expect(eligibility(facts({ linkedRefunds: 2 })).currencyLocked).toBe(null);
    const r = eligibility(facts({ linkedTransactionId: withRefund }, plainRow({ type: "refund" })));
    expect(r.typeLocked).toBe("edit.locked.linkedRefund");
    expect(eligibility(facts({}, plainRow({ type: "refund" }))).typeLocked).toBe(null);
  });

  it("leaves a transfer open (its type is fixed by typesFor)", () => {
    const row = plainRow({ type: "transfer", to_account_id: savings, to_amount_minor: 1250, to_currency: "EUR", category_id: null });
    expect(eligibility(facts({}, row)).blocked).toBe(null);
  });

  it("blocks a row whose money group cannot fit in a proposal (trap 20)", () => {
    const legs = Array.from({ length: 12 }, (_, i) => ({ amount_minor: 100 + i, category_id: `C${i}`, note: "é".repeat(400) }));
    expect(eligibility(facts({}, plainRow({ category_id: null }, legs))).blocked).toBe("edit.blocked.tooLarge");
    const small = Array.from({ length: 3 }, (_, i) => ({ amount_minor: 100 + i, category_id: `C${i}`, note: "ok" }));
    expect(eligibility(facts({}, plainRow({ category_id: null }, small))).blocked).toBe(null);
  });

  it("reads the facts from the mirror", async () => {
    const client = await fixtureClient13();
    const q = (sql: string, params?: Parameters<typeof client.queryObjects>[1]) => client.queryObjects(sql, params);
    const rec = await loadRowFacts(q, receipted);
    expect(rec?.hasReceipt).toBe(true);
    expect(eligibility(rec as RowFacts).typeLocked).toBe("edit.locked.receipt");
    const exp = await loadRowFacts(q, withRefund);
    expect(exp?.hasReceipt).toBe(false);
    expect(exp?.linkedRefunds).toBe(1);
    expect(eligibility(exp as RowFacts).typeLocked).toBe("edit.locked.refunds");
    const ref = await loadRowFacts(q, refund);
    expect(ref?.linkedTransactionId).toBe(withRefund);
    expect(eligibility(ref as RowFacts).typeLocked).toBe("edit.locked.linkedRefund");
    const tr = await loadRowFacts(q, transfer);
    expect(tr?.row.transaction.type).toBe("transfer");
    expect(tr?.row.transaction.to_account_id).toBe(savings);
    expect(await loadRowFacts(q, "nope")).toBe(null);
  });

  it("sees an archived account", async () => {
    const client = await fixtureClient13();
    const asked: string[] = [];
    const q = async (sql: string, params?: Parameters<typeof client.queryObjects>[1]) => {
      if (sql.includes("is_archived = 1")) {
        asked.push(sql);

        return [{ n: 1 }];
      }

      return client.queryObjects(sql, params);
    };
    const f = await loadRowFacts(q, transfer);
    expect(f?.accountArchived).toBe(true);
    expect(asked.length).toBe(1);
    expect(eligibility(f as RowFacts).blocked).toBe("edit.blocked.archived");
    const real = await loadRowFacts((sql, params) => client.queryObjects(sql, params), transfer);
    expect(real?.accountArchived).toBe(false);
  });

  it("the stored row equals the mirror's columns", async () => {
    const client = await fixtureClient13();
    const f = await loadRowFacts((sql, params) => client.queryObjects(sql, params), transfer);
    const stored = await client.queryObjects("SELECT amount_minor, to_amount_minor, semantic_revision, payee_id FROM transactions WHERE id = ?", [transfer]);
    expect(f?.row.transaction.amount_minor).toBe(Number(stored[0]?.["amount_minor"]));
    expect(f?.row.transaction.semantic_revision).toBe(Number(stored[0]?.["semantic_revision"]));
    const c = await choices();
    const payeeRow = (await client.queryObjects("SELECT id, payee_id FROM transactions WHERE payee_id = ? LIMIT 1", [oldBakery]))[0];
    if (payeeRow !== undefined) {
      const g = await loadRowFacts((sql, params) => client.queryObjects(sql, params), String(payeeRow["id"]));
      expect(g?.row.transaction.payee_id).toBe(oldBakery);
      expect(draftFromRow(g?.row as MirrorRow, c).payee.kind).toBe("existing");
    }
  });
});

// The valid update cases of proposal-changes-v1.json, rebuilt from form values.
interface Case {
  name: string;
  input: string;
  expect: { ok: boolean; kind?: string };
}

const skipped = new Set([
  "valid-update-cross-currency-transfer-amounts", // the vector's to_currency does not match the fixture's savings account
  "valid-update-same-currency-transfer-amounts-without-account-group", // the form copies the amount for same-currency accounts, as a new transfer must
  "valid-update-non-nfc-base", // base differs from changes only by normalization: a form cannot make that edit
  "valid-update-base-amount-zero", // a base the form never shows (amount 0): the form cannot start from it
]);

function applyFields(d: EntryDraft, f: Fields, currency: string): EntryDraft {
  const amount = (minor: number): string => decimalString(minor, minorUnitExponent(currency));
  let out = d;
  if (f.date !== undefined) {
    out = { ...out, date: f.date };
  }
  if (f.account !== undefined) {
    out = { ...out, accountId: f.account.account_id };
  }
  if (f.money !== undefined) {
    const m = f.money;
    out = {
      ...out,
      type: m.type,
      amount: amount(m.amount_minor),
      categoryId: m.category_id,
      split: m.split_legs.map((leg) => ({ categoryId: leg.category_id, amount: amount(leg.amount_minor), note: leg.note ?? "" })),
      payee: m.payee_id !== null ? { kind: "existing", id: m.payee_id } : m.payee_name !== null ? { kind: "new", name: m.payee_name } : { kind: "none" },
      toAccountId: m.to_account_id,
      toAmount: m.to_amount_minor === null ? "" : amount(m.to_amount_minor),
    };
  }
  if (f.note !== undefined) {
    out = { ...out, note: f.note.note ?? "" };
  }
  if (f.tags !== undefined) {
    out = { ...out, tagIds: f.tags };
  }

  return out;
}

describe("proposal-changes-v1 valid updates rebuilt from form values", () => {
  for (const c of (vectors.cases as Case[]).filter((x) => x.expect.ok && x.expect.kind === "transaction.update" && !skipped.has(x.name))) {
    it(c.name, async () => {
      const choicesNow = await choices();
      const decoded = decodeChange(utf8(c.input));
      if (decoded.type !== "update") {
        throw new Error("want an update");
      }
      const u = decoded.update;
      // A row whose columns are the vector's base; the groups the case does not name get ordinary values.
      const b = u.base;
      const row = plainRow(
        {
          id: u.transaction_id,
          transaction_date: b.date ?? "2026-11-01",
          account_id: b.account?.account_id ?? current,
          currency: b.account?.currency ?? "EUR",
          amount_minor: b.money?.amount_minor ?? 1250,
          category_id: b.money ? b.money.category_id : groceries,
          payee_id: b.money?.payee_id ?? null,
          type: b.money?.type ?? "expense",
          to_account_id: b.money?.to_account_id ?? null,
          to_amount_minor: b.money?.to_amount_minor ?? null,
          to_currency: b.money?.to_currency ?? null,
          note: b.note ? b.note.note : null,
          semantic_revision: u.base_semantic_revision,
        },
        b.money?.split_legs ?? [],
        b.tags ?? [],
      );
      const original = draftFromRow(row, choicesNow);
      const accountCurrency = (id: string): string => choicesNow.accounts.find((a) => a.id === id)?.currency ?? "EUR";
      const draft = applyFields(original, u.changes, accountCurrency(u.changes.account?.account_id ?? original.accountId));
      const built = buildChange(row, original, draft, choicesNow, localToday(new Date(2026, 10, 10)));
      if (!built.ok || built.change.type !== "update") {
        throw new Error(`${c.name}: ${JSON.stringify(built)}`);
      }
      expect(JSON.parse(updateText(built.change.update))).toEqual(JSON.parse(c.input));
      expect(JSON.stringify(Array.from(encodeChange(built.change)))).toBe(JSON.stringify(Array.from(utf8(updateText(u)))));
      // Content bytes are canonical when the vector says so.
      expect(updateText(built.change.update)).toBe(c.input);
    });
  }
});
