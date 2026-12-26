import { signal } from "@preact/signals";
import { render } from "preact";
import { ToastRegion, dismissToast } from "../app/Toast";
import { type NotSent } from "../bulk/SelectionBar";
import { type BulkAction } from "../bulk/bulkEligibility";
import { type BulkParams, loadBulkRows, planBulk, skippedByReason } from "../bulk/bulkModel";
import { type Choices, loadChoices } from "../entry/entryModel";
import { queryOf } from "../entry/choices";
import type { Entry, ImportedFile } from "../inbox/client";
import type { PendingChange } from "../inbox/pending";
import { fixtureClient13 } from "../reports/fixture";
import type { ReportClient } from "../reports/run";
import { dataRevision } from "../net/sync";
import { describe, expect, it } from "../test/runner";
import { QuickEntry } from "./QuickEntry";

// Bulk mode of the palette, on mirror-1.3.json.
const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const today = "2026-11-10";
const actions: readonly BulkAction[] = ["editCategory", "editPayee", "editDate", "editNotes", "addTag", "removeTag", "delete"];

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

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const live: (() => void)[] = [];

function scenario(name: string, body: () => Promise<void>): void {
  it(name, async () => {
    try {
      await body();
    } finally {
      dismissToast();
      for (const done of live.splice(0)) {
        done();
      }
    }
  });
}

/** A mixed selection: rows the actions change and rows they skip, one of each reason. */
async function mixed(): Promise<{ ids: string[]; choices: Choices }> {
  const client = await fixtureClient13();
  const query = queryOf(client);
  const first = async (where: string): Promise<string> => {
    const rows = await query(
      `SELECT t.id FROM transactions t JOIN user_accounts a ON a.id = t.account_id AND a.is_archived = 0 WHERE ${where} ORDER BY t.id LIMIT 1`,
    );
    if (rows[0] === undefined) {
      throw new Error(`the fixture has no row where ${where}`);
    }

    return String(rows[0]["id"]);
  };
  const plain = "t.type = 'expense' AND NOT EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)";
  const ids = [
    await first(`${plain} AND t.category_id = '${groceries}'`), // already like that for Groceries
    await first(`${plain} AND t.category_id <> '${groceries}'`),
    await first("t.type = 'expense' AND EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)"), // split
    await first("t.type = 'transfer'"),
    await first("t.type = 'income'"), // the other category kind
    await first("t.type = 'opening_balance'"), // iPhone only
  ];

  return { ids, choices: await loadChoices(query) };
}

interface Options {
  readonly pending?: readonly PendingChange[];
  /** The call (counted from 1) on which `propose` throws. */
  readonly failOn?: number;
}

async function mount(ids: readonly string[], action: BulkAction, options: Options = {}) {
  const fixture = await fixtureClient13();
  let rowQueries = 0;
  const client: ReportClient = {
    query: async (sql, params) => {
      if (sql.includes("a.balance_start_date")) {
        rowQueries++;
      }

      return fixture.query(sql, params);
    },
  };
  const host = document.createElement("div");
  document.body.append(host);
  const sent: unknown[] = [];
  const calls: string[] = [];
  const done: (readonly NotSent[])[] = [];
  let closed = 0;
  const inbox = {
    propose: async (proposal: unknown): Promise<Entry> => {
      if (options.failOn === sent.length + 1) {
        throw new Error("store");
      }
      sent.push(proposal);

      return { itemId: `item-${String(sent.length)}` } as Entry;
    },
    withdraw: async (itemId: string): Promise<Entry> => {
      calls.push(`withdraw ${itemId}`);

      return { itemId, state: "withdrawn" } as Entry;
    },
    dismiss: async (itemId: string): Promise<void> => {
      calls.push(`dismiss ${itemId}`);
    },
    edit: async () => ({ state: "withdrawn" as const, proposal: null, change: null }),
    entries: signal<readonly Entry[] | undefined>(undefined),
    imported: signal<readonly ImportedFile[]>([]),
    pending: signal<readonly PendingChange[]>(options.pending ?? []),
  };
  const toasts = document.createElement("div");
  document.body.append(toasts);
  live.push(() => {
    render(null, host);
    render(null, toasts);
    host.remove();
    toasts.remove();
  });
  render(<ToastRegion />, toasts);
  render(
    <QuickEntry
      client={client}
      inbox={inbox as never}
      bulk={{ ids, action, actions, onDone: (notSent) => done.push(notSent) }}
      today={today}
      onClose={() => {
        closed++;
      }}
    />,
    host,
  );
  await until(() => host.querySelector("#qe-bulk-preview"), "the preview");
  await settle();
  const $ = <E extends Element>(selector: string): E | null => host.querySelector<E>(selector);
  const click = async (selector: string): Promise<void> => {
    (await until(() => $<HTMLElement>(selector), selector)).click();
    await settle();
  };
  const type = async (selector: string, value: string): Promise<void> => {
    const input = await until(() => $<HTMLInputElement>(selector), selector);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  };
  const pickWord = async (slot: string, optionId: string): Promise<void> => {
    if ($("#qe-word-input") === null) {
      await click(`#qe-word-${slot}`);
    }
    await click(`#qe-options [data-option-id="${optionId}"]`);
  };
  const toast = (): string => document.querySelector("#toast .toast-message")?.textContent ?? "";

  return { host, $, click, type, pickWord, toast, toasts: document, sent, calls, done, closed: () => closed, rowQueries: () => rowQueries };
}

/** The numbers the preview shows: how many will change and how many are skipped for each reason. */
function shown(host: HTMLElement): { will: number; skipped: Record<string, number> } {
  const skipped: Record<string, number> = {};
  for (const line of host.querySelectorAll<HTMLElement>("#qe-bulk-preview .bk-line.skip")) {
    skipped[line.dataset["reason"] ?? ""] = Number(line.querySelector("b")!.textContent);
  }

  return { will: Number(host.querySelector("#qe-bulk-will b")!.textContent), skipped };
}

describe("quick entry, bulk mode", () => {
  scenario("opens on the action's word and says how many rows can change before a value is picked", async () => {
    const { ids } = await mixed();
    const bulk = await mount(ids, "editCategory");
    const dialog = bulk.$<HTMLDialogElement>("#quick-entry")!;
    expect(dialog.open).toBe(true);
    expect(dialog.dataset["mode"]).toBe("bulk");
    expect(bulk.$("#qe-word-input")).not.toBe(null);
    expect(bulk.$("#qe-sentence")!.textContent).toContain("File");
    expect(bulk.$("#qe-bulk-count")!.textContent).toBe("6 transactions");
    expect(bulk.$("#qe-bulk-will")!.textContent).toContain("can change");
    expect(bulk.$("#qe-bulk-pick")).not.toBe(null);
    expect(bulk.$<HTMLButtonElement>("#qe-send")!.disabled).toBe(true);
    expect([...bulk.host.querySelectorAll("[data-bulk-action]")].map((b) => b.getAttribute("data-bulk-action"))).toEqual([...actions]);
    // The opening balance is iPhone only before any value is picked.
    expect(shown(bulk.host).skipped["edit.blocked.type"]).toBe(1);
  });

  scenario("the preview matches planBulk for each action on a mixed selection", async () => {
    const { ids, choices } = await mixed();
    const query = queryOf(await fixtureClient13());
    const rows = await loadBulkRows(query, ids);
    const payee = choices.payees[0]!;
    const tag = choices.tags[0]!;
    const pending: PendingChange[] = [{ itemId: "w", transactionId: ids[1]!, kind: "update" }];
    const cases: { action: BulkAction; params: BulkParams; fill: (b: Awaited<ReturnType<typeof mount>>) => Promise<void> }[] = [
      { action: "editCategory", params: { action: "editCategory", categoryId: groceries }, fill: (b) => b.pickWord("category", groceries) },
      { action: "editPayee", params: { action: "editPayee", payee: { kind: "existing", id: payee.id } }, fill: (b) => b.pickWord("payee", payee.id) },
      { action: "editDate", params: { action: "editDate", date: "2026-11-09" }, fill: (b) => b.pickWord("date", "2026-11-09") },
      { action: "editNotes", params: { action: "editNotes", mode: "append", text: "checked" }, fill: (b) => b.type("#qe-note", "checked") },
      { action: "addTag", params: { action: "addTag", tagId: tag.id }, fill: (b) => b.pickWord("tags", tag.id) },
      { action: "removeTag", params: { action: "removeTag", tagId: tag.id }, fill: (b) => b.pickWord("tags", tag.id) },
      { action: "delete", params: { action: "delete" }, fill: async () => undefined },
    ];
    for (const { action, params, fill } of cases) {
      const plan = planBulk(params, rows, choices, today, pending);
      if (!plan.ok) {
        throw new Error(plan.message);
      }
      const bulk = await mount(ids, action, { pending });
      await fill(bulk);
      const want: Record<string, number> = {};
      for (const { reason, count } of skippedByReason(plan.skipped)) {
        want[reason] = count;
      }
      expect(shown(bulk.host)).toEqual({ will: plan.items.length, skipped: want });
      expect(bulk.$("#qe-bulk-will")!.textContent).toContain("will change");
      expect(bulk.$("#qe-bulk-pick")).toBe(null);
      bulk.host.remove();
    }
    // The selection has a skip of each kind the plan knows for Groceries.
    const groceriesPlan = planBulk({ action: "editCategory", categoryId: groceries }, rows, choices, today, pending);
    const reasons = groceriesPlan.ok ? skippedByReason(groceriesPlan.skipped).map((r) => r.reason as string) : [];
    for (const reason of ["bulk.skip.noChange", "bulk.skip.waiting", "bulk.blocker.requiresUnsplitTransactions", "bulk.blocker.requiresCompatibleCategoryKind", "edit.blocked.type"]) {
      expect(reasons.includes(reason)).toBe(true);
    }
  });

  scenario("reads the rows once and keeps them pinned across background snapshot updates", async () => {
    const { ids } = await mixed();
    const bulk = await mount(ids, "editCategory");
    const before = bulk.rowQueries();
    expect(before > 0).toBe(true);
    await bulk.type("#qe-word-input", "gro");
    await bulk.type("#qe-word-input", "groc");
    await bulk.pickWord("category", groceries);
    expect(bulk.rowQueries()).toBe(before);
    // A background snapshot bump must not silently re-query rows and advance base_semantic_revision.
    dataRevision.value++;
    await settle();
    expect(bulk.rowQueries()).toBe(before);
  });

  scenario("sends one item per eligible row with progress, one toast, and keeps the skipped rows selected", async () => {
    const { ids, choices } = await mixed();
    const rows = await loadBulkRows(queryOf(await fixtureClient13()), ids);
    const plan = planBulk({ action: "editCategory", categoryId: groceries }, rows, choices, today, []);
    if (!plan.ok) {
      throw new Error(plan.message);
    }
    const bulk = await mount(ids, "editCategory");
    await bulk.pickWord("category", groceries);
    expect(bulk.$("#qe-send")!.textContent).toBe(`Send ${String(plan.items.length)} change${plan.items.length === 1 ? "" : "s"}`);
    await bulk.click("#qe-send");
    await until(() => bulk.closed() === 1, "the palette to close");
    expect(bulk.sent.length).toBe(plan.items.length);
    expect(bulk.done.length).toBe(1);
    const notSent = bulk.done[0]!;
    expect(notSent.map((n) => n.id)).toEqual(plan.skipped.map((s) => s.id));
    // Short words, not the long messages.
    for (const row of notSent) {
      expect(row.why.length > 0 && row.why.length < 40).toBe(true);
      expect(row.name.length > 0).toBe(true);
    }
    expect(notSent.some((n) => n.why === "already like that")).toBe(true);
    expect(bulk.toast()).toBe(`${String(plan.items.length)} sent to your iPhone, ${String(plan.skipped.length)} skipped.`);
  });

  scenario("Undo withdraws the whole batch", async () => {
    const { ids } = await mixed();
    const bulk = await mount(ids, "editNotes");
    await bulk.type("#qe-note", "checked");
    const k = Number(bulk.$("#qe-bulk-will b")!.textContent);
    await bulk.click("#qe-send");
    await until(() => bulk.closed() === 1, "the palette to close");
    expect(bulk.sent.length).toBe(k);
    bulk.toasts.querySelector<HTMLButtonElement>('button[data-action="undo"]')!.click();
    await until(() => bulk.toast() === "Withdrawn.", "the toast");
    const want: string[] = [];
    for (let i = 1; i <= k; i++) {
      want.push(`withdraw item-${String(i)}`, `dismiss item-${String(i)}`);
    }
    expect(bulk.calls).toEqual(want);
  });

  scenario("a store failure mid-way stops the loop, reports the count and keeps the palette open", async () => {
    const { ids } = await mixed();
    const bulk = await mount(ids, "editNotes", { failOn: 2 });
    await bulk.type("#qe-note", "checked");
    const k = Number(bulk.$("#qe-bulk-will b")!.textContent);
    expect(k > 2).toBe(true);
    await bulk.click("#qe-send");
    await until(() => (bulk.$("#qe-error")?.textContent ?? "") !== "", "the error");
    expect(bulk.sent.length).toBe(1);
    expect(bulk.$("#qe-error")!.textContent).toBe(`${String(k - 1)} could not be stored in this browser; try again.`);
    expect(bulk.closed()).toBe(0);
    expect(bulk.done.length).toBe(0);
    expect(bulk.$<HTMLButtonElement>("#qe-send")!.disabled).toBe(false);
    // What did go out can still be undone.
    expect(bulk.toast()).toBe("1 sent to your iPhone.");
  });

  scenario("a deletion shows the iPhone's promise and sends deletions", async () => {
    const { ids } = await mixed();
    const bulk = await mount(ids, "delete");
    expect(bulk.$("#qe-bulk-delete-text")!.textContent).toContain("Nothing is deleted yet");
    expect(bulk.$("#qe-send")!.className).toBe("danger");
    expect(bulk.$("#qe-send")!.textContent).toContain("deletion");
    await bulk.click("#qe-send");
    await until(() => bulk.closed() === 1, "the palette to close");
    for (const proposal of bulk.sent) {
      expect((proposal as { type: string }).type).toBe("delete");
    }
  });

  scenario("a tab switches the action and clears the value; Escape closes the open word first", async () => {
    const { ids } = await mixed();
    const bulk = await mount(ids, "editCategory");
    await bulk.pickWord("category", groceries);
    expect(bulk.$("#qe-word-category")!.textContent).toContain("Groceries");
    await bulk.click('[data-bulk-action="editNotes"]');
    expect(bulk.$("#qe-note")).not.toBe(null);
    expect(bulk.$("#qe-sentence")!.textContent).toContain("the note of");
    await bulk.click('[data-note-mode="clear"]');
    expect(bulk.$("#qe-note")).toBe(null);
    expect(bulk.$("#qe-bulk-pick")).toBe(null);
    await bulk.click('[data-bulk-action="addTag"]');
    expect(bulk.$("#qe-word-input")).not.toBe(null);
    bulk.$<HTMLDialogElement>("#quick-entry")!.dispatchEvent(new Event("cancel", { cancelable: true }));
    await settle();
    expect(bulk.$("#qe-word-input")).toBe(null);
    expect(bulk.$<HTMLDialogElement>("#quick-entry")!.open).toBe(true);
  });

  scenario("keeps a natural tab order, and every tab has its name though only the chosen one shows its word", async () => {
    const { ids } = await mixed();
    const bulk = await mount(ids, "editCategory");
    const dialog = bulk.$<HTMLElement>("#quick-entry")!;
    const reach = [...dialog.querySelectorAll<HTMLElement>("button, input, [tabindex]")].filter((e) => !e.hasAttribute("disabled") && e.tabIndex >= 0);
    expect(reach.filter((e) => e.tabIndex > 0).length).toBe(0);
    expect(reach.map((e) => e.id).filter((id) => id !== "").slice(0, 9)).toEqual([
      "qe-bulk-editCategory", "qe-bulk-editPayee", "qe-bulk-editDate", "qe-bulk-editNotes", "qe-bulk-addTag", "qe-bulk-removeTag", "qe-bulk-delete", "qe-close", "qe-word-input",
    ]);
    for (const tab of dialog.querySelectorAll<HTMLElement>("[data-bulk-action]")) {
      expect((tab.getAttribute("aria-label") ?? "").length > 0).toBe(true);
      expect(tab.getAttribute("title")).toBe(tab.getAttribute("aria-label"));
    }
    expect(dialog.querySelector(".qe-context")!.textContent).toBe("6 selected");
  });
});
