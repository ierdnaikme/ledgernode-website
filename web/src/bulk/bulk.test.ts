import { type Choices, loadChoices } from "../entry/entryModel";
import { queryOf } from "../entry/choices";
import { fixtureClient13 } from "../reports/fixture";
import { describe, expect, it } from "../test/runner";
import { type BulkItem, type SelectionItem, blockerKeys, maxSelection, rowBlocker, state } from "./bulkEligibility";
import { type BulkRow, loadBulkRows, noteAfter, planBulk, skippedByReason } from "./bulkModel";
import { t } from "../i18n/i18n";

const item = (id: string, type: string, currency = "EUR", isSplit = false): SelectionItem => ({ id, type, currency, isSplit });

describe("bulk eligibility, ported from BulkTransactionEligibility", () => {
  // TransactionBulkMutationServiceTests.testEligibilityExplainsDisabledBulkActions, case for case,
  // for the actions the website offers.
  const expense = item("expense", "expense");
  const refund = item("refund", "refund");
  const income = item("income", "income");
  const gbpExpense = item("gbp-expense", "expense", "GBP");
  const transfer = item("transfer", "transfer");
  const split = item("split", "expense", "EUR", true);

  it("explains disabled bulk actions with the phone's blockers and messages", () => {
    expect(state("delete", [])).toBe("emptySelection");
    expect(t(blockerKeys.emptySelection)).toBe("Select transactions first.");

    expect(state("editCategory", [expense, refund])).toBe(null);

    expect(state("editCategory", [expense, income])).toBe("requiresCompatibleCategoryKind");
    expect(t(blockerKeys.requiresCompatibleCategoryKind)).toBe("Requires matching category type.");

    // mixedCurrency: amount and account stay on the phone (E12); category and payee are not affected.
    expect(state("editCategory", [expense, gbpExpense])).toBe(null);

    expect(state("editPayee", [expense, transfer])).toBe("requiresSimpleTransactions");
    expect(t(blockerKeys.requiresSimpleTransactions)).toBe("Requires expense, income, or refund transactions.");
    expect(state("editDate", [expense, transfer])).toBe(null);
    expect(state("editNotes", [expense, transfer])).toBe(null);
    expect(state("delete", [expense, transfer])).toBe(null);

    expect(state("editCategory", [split])).toBe("requiresUnsplitTransactions");
    expect(t(blockerKeys.requiresUnsplitTransactions)).toBe("Split transactions must be edited individually for amount, category, or type.");
    expect(state("delete", [split])).toBe(null);
    expect(state("editDate", [split])).toBe(null);
    expect(state("editPayee", [split])).toBe(null);
    expect(state("editNotes", [split])).toBe(null);
    expect(t(blockerKeys.requiresSingleCurrency)).toBe("Requires one currency.");
  });

  it("asks the same question of one row at a time, plus E6", () => {
    const row = (over: Partial<BulkItem>): BulkItem => ({ ...item("x", "expense"), accountArchived: false, ...over });
    expect(rowBlocker("editCategory", row({ isSplit: true }))).toBe("bulk.blocker.requiresUnsplitTransactions");
    expect(rowBlocker("editPayee", row({ type: "transfer" }))).toBe("bulk.blocker.requiresSimpleTransactions");
    expect(rowBlocker("editCategory", row({ type: "income" }), "expense")).toBe("bulk.blocker.requiresCompatibleCategoryKind");
    expect(rowBlocker("editCategory", row({ type: "refund" }), "expense")).toBe(null);
    expect(rowBlocker("delete", row({ type: "balance_adjustment" }))).toBe("edit.blocked.type");
    expect(rowBlocker("editNotes", row({ type: "opening_balance" }))).toBe("edit.blocked.type");
    expect(rowBlocker("editDate", row({ accountArchived: true }))).toBe("edit.blocked.archived");
    expect(rowBlocker("addTag", row({ type: "transfer" }))).toBe(null);
  });

  it("caps a selection at the inbox cap", () => {
    expect(maxSelection).toBe(256);
  });

  it("joins an appended note with “ · ” and refuses one that grows too long", () => {
    expect(noteAfter(null, "append", " lunch ")).toBe("lunch");
    expect(noteAfter("paid cash", "append", "lunch")).toBe("paid cash · lunch");
    expect(noteAfter("paid cash", "replace", "lunch")).toBe("lunch");
    expect(noteAfter("paid cash", "clear", "")).toBe(null);
    expect(noteAfter("x".repeat(393), "append", "lunch")).toBe(false);
    expect(noteAfter(null, "append", "line\nbreak")).toBe(false);
  });
});

describe("bulk plans on mirror-1.3", () => {
  let cached: Promise<{ choices: Choices; rows: BulkRow[] }> | undefined;
  const fixture = () =>
    (cached ??= fixtureClient13().then(async (client) => {
      const query = queryOf(client);
      const ids = (await query("SELECT id FROM transactions ORDER BY transaction_date DESC, id")).map((r) => String(r["id"]));

      return { choices: await loadChoices(query), rows: await loadBulkRows(query, ids) };
    }));

  it("makes one update per eligible row and lists the rest with their reasons", async () => {
    const { choices, rows } = await fixture();
    const groceries = choices.categories.find((c) => c.kind === "expense")!;
    const plan = planBulk({ action: "editCategory", categoryId: groceries.id }, rows, choices, "2026-11-12", []);
    if (!plan.ok) {
      throw new Error(plan.message);
    }
    expect(plan.items.length + plan.skipped.length).toBe(rows.length);
    for (const { change } of plan.items) {
      expect(change.type).toBe("update");
      if (change.type === "update") {
        expect(Object.keys(change.update.changes)).toEqual(["money"]);
        expect(change.update.changes.money!.category_id).toBe(groceries.id);
        expect(change.update.base.money!.category_id === groceries.id).toBe(false);
      }
    }
    const reasons = skippedByReason(plan.skipped).map((s) => s.reason);
    expect(reasons.includes("bulk.blocker.requiresUnsplitTransactions") || reasons.includes("bulk.blocker.requiresSimpleTransactions")).toBe(true);
    expect(reasons.includes("bulk.skip.noChange")).toBe(true);
  });

  it("skips a row whose change of the same kind is already waiting, and refuses bad parameters up front", async () => {
    const { choices, rows } = await fixture();
    const first = rows.find((r) => r.item.type === "expense" && !r.item.accountArchived)!;
    const plan = planBulk({ action: "editNotes", mode: "append", text: "checked" }, [first], choices, "2026-11-12", [
      { itemId: "w", transactionId: first.item.id, kind: "update" },
    ]);
    expect(plan.ok && plan.skipped[0]?.reason).toBe("bulk.skip.waiting");
    const deletion = planBulk({ action: "delete" }, [first], choices, "2026-11-12", [{ itemId: "w", transactionId: first.item.id, kind: "update" }]);
    expect(deletion.ok && deletion.items.length).toBe(1);
    expect(planBulk({ action: "editDate", date: "2027-01-01" }, [first], choices, "2026-11-12", [])).toEqual({ ok: false, message: "entry.error.dateFuture" });
    expect(planBulk({ action: "editCategory", categoryId: "nope" }, [first], choices, "2026-11-12", [])).toEqual({ ok: false, message: "entry.error.category" });
  });

  it("adds and removes a tag as a whole tags group, and skips a row that already has it", async () => {
    const { choices, rows } = await fixture();
    const tag = choices.tags[0]!;
    const withTag = rows.find((r) => r.row.tagIds.includes(tag.id))!;
    const without = rows.find((r) => !r.row.tagIds.includes(tag.id) && r.item.type === "expense" && !r.item.accountArchived)!;
    const add = planBulk({ action: "addTag", tagId: tag.id }, [withTag, without], choices, "2026-11-12", []);
    if (!add.ok) {
      throw new Error(add.message);
    }
    expect(add.items.map((i) => i.id)).toEqual([without.item.id]);
    expect(add.skipped).toEqual([{ id: withTag.item.id, reason: "bulk.skip.noChange" }]);
    const change = add.items[0]!.change;
    expect(change.type === "update" ? change.update.changes.tags!.includes(tag.id) : false).toBe(true);
    const remove = planBulk({ action: "removeTag", tagId: tag.id }, [withTag], choices, "2026-11-12", []);
    expect(remove.ok && remove.items.length).toBe(withTag.item.accountArchived ? 0 : 1);
  });
});
