import { signal } from "@preact/signals";
import { render } from "preact";
import { ToastRegion, dismissToast } from "../app/Toast";
import { type Entry, type ImportedFile } from "../inbox/client";
import type { PendingChange } from "../inbox/pending";
import { fixtureClient13 } from "../reports/fixture";
import type { ReportClient } from "../reports/run";
import type { ChangeProposal } from "../spec/changes";
import { describe, expect, it } from "../test/runner";
import { markerText } from "../edit/kinds";
import { QuickEntry } from "./QuickEntry";
import type { ChangeRequest } from "./quickLoad";

// Edit, delete and blocked rows of the palette, on mirror-1.3.json.
const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const dining = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78";
const wallet = "52967931-2CF4-4635-B0C4-19307CF80493"; // RON
const savings = "0A112BD6-C903-4135-9F01-B31AEEC0E050";
const receipted = "612EFDFE-1AA3-4C40-BDA5-5752B7B2364D";
const withRefund = "18D98D52-93C4-4442-9216-D589934B5D50";
const linkedRefund = "AC4E756B-4F94-4856-B466-C8FFB5E73BD7";
const transfer = "862458C9-F7A1-4BB0-833F-D006FAC25BAA";
const openingBalance = "82115D8C-DBF4-4ADB-9DD0-4DD21DDFAB80";

const allKinds = ["transaction.create.v1", "transaction.update.v1", "transaction.delete.v1", "transaction.review.v1"];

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

// Whatever a test mounted is torn down even when it fails, so a failed test does not leave a modal
// dialog that makes the rest of the page inert for the tests after it.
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

/** A plain expense of the fixture: no receipt, no linked refund, on an open account, unsplit. */
async function plainExpense(): Promise<{ id: string; note: string | null; revision: number }> {
  const client = await fixtureClient13();
  const rows = await client.queryObjects(
    `SELECT t.id, t.note, t.semantic_revision FROM transactions t
     JOIN user_accounts a ON a.id = t.account_id AND a.is_archived = 0
     WHERE t.type = 'expense' AND t.linked_transaction_id IS NULL AND t.category_id = ?
       AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM transactions x WHERE x.linked_transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)
     ORDER BY t.id LIMIT 1`,
    [groceries],
  );
  const row = rows[0]!;

  return { id: String(row["id"]), note: row["note"] === null ? null : String(row["note"]), revision: Number(row["semantic_revision"]) };
}

interface Options {
  readonly accepts?: readonly string[];
  readonly entries?: readonly Entry[];
  readonly pending?: readonly PendingChange[];
  /** What `inbox.edit` answers: the waiting change it took back, or null when the phone took it. */
  readonly takenBack?: ChangeProposal | null;
  /** What `inbox.withdraw` answers. */
  readonly withdrawState?: Entry["state"];
  /** Replaces the mirror queries (the rest go to the fixture). */
  readonly rewrite?: (sql: string) => { columns: string[]; rows: unknown[][] } | null;
}

async function mount(request: ChangeRequest, options: Options = {}) {
  const fixture = await fixtureClient13();
  const client: ReportClient = {
    query: async (sql, params) => (options.rewrite?.(sql) as Awaited<ReturnType<ReportClient["query"]>> | null | undefined) ?? fixture.query(sql, params),
  };
  const host = document.createElement("div");
  document.body.append(host);
  const sent: { proposal: unknown; replaces: string | undefined }[] = [];
  const calls: string[] = [];
  let closed = 0;
  const inbox = {
    propose: async (proposal: unknown, replaces?: string): Promise<Entry> => {
      sent.push({ proposal, replaces });

      return { itemId: `item-${String(sent.length)}` } as Entry;
    },
    withdraw: async (itemId: string): Promise<Entry> => {
      calls.push(`withdraw ${itemId}`);

      return { itemId, state: options.withdrawState ?? "withdrawn" } as Entry;
    },
    dismiss: async (itemId: string): Promise<void> => {
      calls.push(`dismiss ${itemId}`);
    },
    edit: async (itemId: string) => {
      calls.push(`edit ${itemId}`);

      return { state: "withdrawn" as const, proposal: null, change: options.takenBack ?? null };
    },
    entries: signal<readonly Entry[] | undefined>(options.entries),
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
      change={request}
      accepts={options.accepts ?? allKinds}
      today="2026-11-10"
      onClose={() => {
        closed++;
      }}
    />,
    host,
  );
  await until(() => host.querySelector("#quick-entry:not([data-mode='add'])") && host.querySelector("#qe-amount, #qe-blocked-close, #qe-delete-back, #edit-gone"), "the palette");
  await settle();
  const $ = <E extends Element>(selector: string): E | null => host.querySelector<E>(selector);
  const type = async (selector: string, value: string): Promise<void> => {
    const input = await until(() => $<HTMLInputElement>(selector), selector);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  };
  const click = async (selector: string): Promise<void> => {
    (await until(() => $<HTMLElement>(selector), selector)).click();
    await settle();
  };
  const pickWord = async (slot: string, optionId: string): Promise<void> => {
    await click(`#qe-word-${slot}`);
    await until(() => $("#qe-word-input"), "the word's input");
    await click(`#qe-options [data-option-id="${optionId}"]`);
  };
  const escape = async (): Promise<void> => {
    $<HTMLDialogElement>("#quick-entry")!.dispatchEvent(new Event("cancel", { cancelable: true }));
    await settle();
  };
  // The toast region lives outside the tree, inside the open dialog.
  const toast = (): string => document.querySelector("#toast .toast-message")?.textContent ?? "";
  const done = (): void => {
    render(null, host);
    render(null, toasts);
  };

  return { host, $, type, click, pickWord, escape, toast, toasts: document, sent, calls, done, closed: () => closed };
}

describe("quick entry, edit mode", () => {
  scenario("opens on the amount with its text selected, and Send change waits for a change", async () => {
    const row = await plainExpense();
    const form = await mount({ transactionId: row.id, mode: "edit" });
    const dialog = form.$<HTMLDialogElement>("#quick-entry")!;
    expect(dialog.open).toBe(true);
    expect(dialog.dataset["mode"]).toBe("edit");
    const amount = form.$<HTMLInputElement>("#qe-amount")!;
    expect(document.activeElement).toBe(amount);
    expect([amount.selectionStart, amount.selectionEnd]).toEqual([0, amount.value.length]);
    expect(form.$(".qe-context")!.textContent).toContain("Editing");
    expect(form.$("#qe-type-expense")).not.toBe(null);
    expect(form.$("#qe-type-transfer")).toBe(null);
    expect(form.$<HTMLButtonElement>("#qe-send")!.disabled).toBe(true);
    expect(form.$("#qe-send")!.textContent).toBe("Send change");
    expect(form.$("#qe-changes")).toBe(null);
    expect(form.$("#qe-delete")).not.toBe(null);
    await form.click("#qe-send");
    expect(form.sent.length).toBe(0);
    form.done();
  });

  scenario("sends only the groups that differ, shows the changes, and its toast can be undone", async () => {
    const row = await plainExpense();
    const form = await mount({ transactionId: row.id, mode: "edit" });
    await form.type("#qe-note", "changed from the website");
    await form.pickWord("category", dining);
    expect(form.$<HTMLElement>("#qe-word-category")!.dataset["changed"]).toBe("true");
    expect(form.$("#qe-word-category")!.getAttribute("title")).toBe("was Groceries");
    expect(form.$<HTMLButtonElement>("#qe-send")!.disabled).toBe(false);
    expect(form.$("#qe-changes")!.textContent).toBe("2 changes");
    await form.click("#qe-changes");
    expect([...form.host.querySelectorAll("#qe-changes-list li")].map((li) => li.getAttribute("data-group"))).toEqual(["money", "note"]);
    expect(form.$('#qe-changes-list [data-group="money"]')!.textContent).toContain("Groceries → Dining");
    await form.click("#qe-send");
    await until(() => form.sent.length > 0, "the change");
    const change = form.sent[0]!.proposal as ChangeProposal;
    expect(change.type).toBe("update");
    if (change.type === "update") {
      expect(Object.keys(change.update.changes).sort()).toEqual(["money", "note"]);
      expect(change.update.changes.note).toEqual({ note: "changed from the website" });
      expect(change.update.changes.money!.category_id).toBe(dining);
      expect(change.update.base.money!.category_id).toBe(groceries);
      expect(change.update.base_semantic_revision).toBe(row.revision);
    }
    expect(form.sent[0]!.replaces).toBe(undefined);
    await until(() => form.closed() === 1, "the palette to close");
    expect(form.toast()).toContain("The transaction changes when you review it there.");
    // Undo withdraws what the send created and dismisses it.
    form.toasts.querySelector<HTMLButtonElement>('button[data-action="undo"]')!.click();
    await until(() => form.calls.includes("dismiss item-1"), "the dismissal");
    expect(form.calls).toEqual(["withdraw item-1", "dismiss item-1"]);
    await until(() => form.toast() === "Withdrawn.", "the toast");
    form.done();
  });

  scenario("a category change alone sends only the money group", async () => {
    const row = await plainExpense();
    const form = await mount({ transactionId: row.id, mode: "edit" });
    await form.pickWord("category", dining);
    await form.click("#qe-send");
    await until(() => form.sent.length > 0, "the change");
    const change = form.sent[0]!.proposal as ChangeProposal;
    expect(change.type === "update" ? Object.keys(change.update.changes) : null).toEqual(["money"]);
    form.done();
  });

  scenario("Undo says so when the phone already took the change", async () => {
    const row = await plainExpense();
    const form = await mount({ transactionId: row.id, mode: "edit" }, { withdrawState: "sent" });
    await form.type("#qe-note", "late");
    await form.click("#qe-send");
    await until(() => form.closed() === 1, "the palette to close");
    form.toasts.querySelector<HTMLButtonElement>('button[data-action="undo"]')!.click();
    await until(() => form.toast().startsWith("Too late"), "the toast");
    expect(form.calls).toEqual(["withdraw item-1"]);
    form.done();
  });

  scenario("marks the changed words and puts a change back", async () => {
    const row = await plainExpense();
    const form = await mount({ transactionId: row.id, mode: "edit" });
    await form.pickWord("category", dining);
    await form.type("#qe-amount", "99.00");
    expect(form.$("#qe-amount-was")).not.toBe(null);
    await form.click("#qe-changes");
    expect(form.$('#qe-changes-list [data-group="money"]')).not.toBe(null);
    await form.click('button[data-put-back="money"]');
    expect(form.$<HTMLElement>("#qe-word-category")!.dataset["changed"]).toBe("false");
    expect(form.$("#qe-amount-was")).toBe(null);
    expect(form.$<HTMLButtonElement>("#qe-send")!.disabled).toBe(true);
    expect(form.$("#qe-changes-list")).toBe(null);
    form.done();
  });

  scenario("refuses an invalid change under its word and sends nothing", async () => {
    const row = await plainExpense();
    const form = await mount({ transactionId: row.id, mode: "edit" });
    await form.type("#qe-amount", "0");
    await form.click("#qe-send");
    expect(form.$("#qe-error")!.textContent).toBe("Enter an amount greater than zero.");
    expect(form.sent.length).toBe(0);
    form.done();
  });

  scenario("keeps a receipt's type and currency, and a linked expense's or refund's type", async () => {
    const withReceipt = await mount({ transactionId: receipted, mode: "edit" });
    expect(withReceipt.$("#qe-type-locked")!.getAttribute("title")).toBe("This expense has a receipt, so its type and currency stay as they are.");
    expect(withReceipt.$("#qe-lock-banner")!.textContent).toContain("receipt");
    await withReceipt.click("#qe-word-account");
    const ids = [...withReceipt.host.querySelectorAll("#qe-options [data-option-id]")].map((o) => o.getAttribute("data-option-id"));
    expect(ids).toContain(savings);
    expect(ids).not.toContain(wallet);
    withReceipt.done();
    const linked = await mount({ transactionId: withRefund, mode: "edit" });
    expect(linked.$("#qe-type-locked")!.getAttribute("title")).toBe("Refunds are linked to this expense, so its type stays as it is.");
    linked.done();
    const refund = await mount({ transactionId: linkedRefund, mode: "edit" });
    expect(refund.$("#qe-type-locked")!.getAttribute("title")).toBe("This refund is linked to an expense, so its type stays as it is.");
    refund.done();
  });

  scenario("offers only a transfer for a transfer", async () => {
    const form = await mount({ transactionId: transfer, mode: "edit" });
    expect(form.$("#qe-type-locked")!.getAttribute("data-type")).toBe("transfer");
    expect(form.$("#qe-word-toAccount")).not.toBe(null);
    expect(form.$("#qe-word-payee")).toBe(null);
    form.done();
  });

  scenario("starts from the waiting change, takes it back only on Send, and replaces it", async () => {
    const row = await plainExpense();
    const waiting: ChangeProposal = {
      type: "update",
      update: { transaction_id: row.id, base_semantic_revision: row.revision, base: { note: { note: row.note } }, changes: { note: { note: "first try" } } },
    };
    const entry = { itemId: "waiting-1", state: "sent", change: waiting, proposal: null } as unknown as Entry;
    const pending: PendingChange[] = [{ itemId: "waiting-1", transactionId: row.id, kind: "update" }];
    const form = await mount({ transactionId: row.id, mode: "edit" }, { entries: [entry], pending, takenBack: waiting });
    expect(form.$<HTMLInputElement>("#qe-note")!.value).toBe("first try");
    expect(form.$("#qe-waiting-banner")!.textContent).toBe("A change to this transaction is waiting for your iPhone. Sending replaces it.");
    expect(form.$("#qe-note")!.className).toContain("changed");
    // Opening took nothing back, and closing leaves it where it was.
    expect(form.calls).toEqual([]);
    await form.type("#qe-note", "second try");
    await form.click("#qe-send");
    await until(() => form.sent.length > 0, "the change");
    expect(form.calls).toEqual(["edit waiting-1"]);
    expect(form.sent[0]!.replaces).toBe("waiting-1");
    const change = form.sent[0]!.proposal as ChangeProposal;
    expect(change.type === "update" ? change.update.changes : null).toEqual({ note: { note: "second try" } });
    await until(() => form.closed() === 1, "the palette to close");
    expect(form.toast()).toBe("Sent to your iPhone. It replaces the earlier one.");
    expect(form.toasts.querySelector('button[data-action="undo"]')).toBe(null);
    form.done();
  });

  scenario("Cancel leaves the waiting change untouched", async () => {
    const row = await plainExpense();
    const waiting: ChangeProposal = {
      type: "update",
      update: { transaction_id: row.id, base_semantic_revision: row.revision, base: { note: { note: row.note } }, changes: { note: { note: "first try" } } },
    };
    const entry = { itemId: "waiting-1", state: "sent", change: waiting, proposal: null } as unknown as Entry;
    const form = await mount({ transactionId: row.id, mode: "edit", waitingItemId: "waiting-1" }, { entries: [entry], takenBack: waiting });
    await form.click("#qe-close");
    await until(() => form.closed() === 1, "the palette to close");
    expect(form.calls).toEqual([]);
    expect(form.sent.length).toBe(0);
    form.done();
  });

  scenario("sends the new change on its own when the phone took the waiting one in the meantime", async () => {
    const row = await plainExpense();
    const waiting: ChangeProposal = {
      type: "update",
      update: { transaction_id: row.id, base_semantic_revision: row.revision, base: { note: { note: row.note } }, changes: { note: { note: "first try" } } },
    };
    const entry = { itemId: "waiting-1", state: "sent", change: waiting, proposal: null } as unknown as Entry;
    const form = await mount({ transactionId: row.id, mode: "edit", waitingItemId: "waiting-1" }, { entries: [entry], takenBack: null });
    await form.type("#qe-note", "second try");
    await form.click("#qe-send");
    await until(() => form.sent.length > 0, "the change");
    expect(form.sent[0]!.replaces).toBe(undefined);
    await until(() => form.closed() === 1, "the palette to close");
    expect(form.toast()).toBe("Your iPhone already took this entry. It may still be added.");
    form.done();
  });

  scenario("a waiting deletion shows its banner and offers no second one", async () => {
    const row = await plainExpense();
    const pending: PendingChange[] = [{ itemId: "d1", transactionId: row.id, kind: "delete" }];
    const form = await mount({ transactionId: row.id, mode: "edit" }, { pending });
    expect(form.$("#qe-waiting-delete")).not.toBe(null);
    expect(form.$("#qe-delete")).toBe(null);
    form.done();
  });
});

describe("quick entry, delete view", () => {
  scenario("asks before sending a deletion, and Escape goes back to the form", async () => {
    const row = await plainExpense();
    const form = await mount({ transactionId: row.id, mode: "edit" });
    await form.type("#qe-note", "keep this");
    await form.click("#qe-delete");
    const dialog = form.$<HTMLDialogElement>("#quick-entry")!;
    expect(dialog.dataset["mode"]).toBe("delete");
    expect(form.$("#qe-delete-text")!.textContent).toBe("Nothing is deleted yet. Your iPhone will ask you before deleting it.");
    expect(document.activeElement?.id).toBe("qe-delete-back");
    await form.escape();
    expect(dialog.open).toBe(true);
    expect(dialog.dataset["mode"]).toBe("edit");
    expect(form.closed()).toBe(0);
    // The form is as it was left.
    expect(form.$<HTMLInputElement>("#qe-note")!.value).toBe("keep this");
    await form.click("#qe-delete");
    await form.click("#qe-delete-confirm");
    await until(() => form.sent.length > 0, "the deletion");
    expect(form.sent[0]!.proposal).toEqual({ type: "delete", delete: { transaction_id: row.id, base_semantic_revision: row.revision } });
    await until(() => form.closed() === 1, "the palette to close");
    expect(form.toast()).toBe("Deletion sent. Your iPhone asks you before deleting it.");
    form.toasts.querySelector<HTMLButtonElement>('button[data-action="undo"]')!.click();
    await until(() => form.calls.includes("dismiss item-1"), "the dismissal");
    form.done();
  });

  scenario("opens straight on the deletion when asked to, and Cancel closes it", async () => {
    const row = await plainExpense();
    const form = await mount({ transactionId: row.id, mode: "delete" });
    expect(form.$<HTMLDialogElement>("#quick-entry")!.dataset["mode"]).toBe("delete");
    expect(form.$("#qe-amount")).toBe(null);
    await form.click("#qe-delete-back");
    await until(() => form.closed() === 1, "the palette to close");
    expect(form.sent.length).toBe(0);
    form.done();
  });
});

describe("quick entry, blocked rows", () => {
  const dialogMode = (form: { $: <E extends Element>(s: string) => E | null }): string | undefined => form.$<HTMLDialogElement>("#quick-entry")!.dataset["mode"];

  scenario("an opening balance opens in the blocked view, with Close only", async () => {
    const form = await mount({ transactionId: openingBalance, mode: "edit" });
    expect(dialogMode(form)).toBe("blocked");
    expect(form.$("#qe-blocked-message")!.textContent).toBe("Balance adjustments and opening balances can only be changed on your iPhone.");
    expect(form.$("#qe-blocked-row")!.textContent).toContain("Opening balance");
    expect(form.$("#qe-send")).toBe(null);
    expect(form.$("#qe-delete")).toBe(null);
    await form.click("#qe-blocked-close");
    await until(() => form.closed() === 1, "the palette to close");
    form.done();
  });

  scenario("an archived account blocks the row, and so does a phone that takes no change", async () => {
    const row = await plainExpense();
    const archived = await mount({ transactionId: row.id, mode: "edit" }, { rewrite: (sql) => (sql.includes("is_archived = 1") ? { columns: ["n"], rows: [[1]] } : null) });
    expect(dialogMode(archived)).toBe("blocked");
    expect(archived.$("#qe-blocked-message")!.textContent).toBe("This transaction is on an archived account. Change it on your iPhone.");
    expect(archived.$("#qe-delete")).toBe(null);
    archived.done();
    const older = await mount({ transactionId: row.id, mode: "edit" }, { accepts: ["transaction.create.v1"] });
    expect(dialogMode(older)).toBe("blocked");
    expect(older.$("#qe-blocked-message")!.textContent).toBe("Update LedgerNode on your iPhone to change transactions here.");
    expect(older.$("#qe-delete")).toBe(null);
    older.done();
  });

  scenario("a row too large to change still offers Delete", async () => {
    const row = await plainExpense();
    const long = "€".repeat(400);
    const legs = Array.from({ length: 8 }, (_, i) => [250, i % 2 === 0 ? groceries : dining, long]);
    const form = await mount(
      { transactionId: row.id, mode: "edit" },
      { rewrite: (sql) => (sql.includes("FROM transaction_split_legs WHERE transaction_id") ? { columns: ["amount_minor", "category_id", "note"], rows: legs } : null) },
    );
    expect(dialogMode(form)).toBe("blocked");
    expect(form.$("#qe-blocked-message")!.textContent).toBe("Too large to change here; change it on your iPhone.");
    expect(form.$("#qe-send")).toBe(null);
    await form.click("#qe-delete");
    expect(dialogMode(form)).toBe("delete");
    await form.click("#qe-delete-confirm");
    await until(() => form.sent.length > 0, "the deletion");
    expect((form.sent[0]!.proposal as ChangeProposal).type).toBe("delete");
    form.done();
  });

  scenario("says so when the transaction is no longer in the ledger", async () => {
    const form = await mount({ transactionId: "00000000-0000-0000-0000-000000000000", mode: "edit" });
    expect(form.$("#edit-gone")!.textContent).toBe("This transaction is no longer in the ledger.");
    form.done();
  });
});

describe("the marker of a row with a waiting change", () => {
  const pending: PendingChange[] = [
    { itemId: "a", transactionId: "T1", kind: "update" },
    { itemId: "b", transactionId: "T2", kind: "delete" },
  ];

  it("says which change waits", () => {
    expect(markerText("T1", pending)).toBe("Change waiting for your iPhone");
    expect(markerText("T2", pending)).toBe("Deletion waiting for your iPhone");
    expect(markerText("T3", pending)).toBe(null);
  });
});
