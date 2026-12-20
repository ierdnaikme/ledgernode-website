import { signal } from "@preact/signals";
import { render } from "preact";
import type { PendingChange } from "../inbox/pending";
import type { Entry, ImportedFile } from "../inbox/client";
import { fixtureClient12 } from "../reports/fixture";
import { ToastRegion } from "../app/Toast";
import type { Proposal } from "../spec/proposal";
import { describe, expect, it } from "../test/runner";
import { createOptionId, splitOptionId } from "./words";
import { QuickEntry } from "./QuickEntry";
import { undoSent } from "./QuickOutbox";

const current = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2";
const savings = "0A112BD6-C903-4135-9F01-B31AEEC0E050";
const wallet = "52967931-2CF4-4635-B0C4-19307CF80493"; // RON
const supermarketAlfa = "1B676976-85C5-4E10-AD95-8673FF4B024F";
const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const dining = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78";
const salary = "7CEFDA1F-8773-4E25-9AF4-D0D3D1493B55";

async function until<T>(read: () => T | null | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = read();
    if (value !== null && value !== undefined && value !== false) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Whatever a test mounted is torn down even when it fails, so a failed test does not leave a modal
// dialog that makes the rest of the page inert for the tests after it.
const live: (() => void)[] = [];

function scenario(name: string, body: () => Promise<void>): void {
  it(name, async () => {
    try {
      await body();
    } finally {
      for (const done of live.splice(0)) {
        done();
      }
    }
  });
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** What a keyboard user can reach in a dialog, in DOM order, and the buttons that have no name. */
function reachable(dialog: HTMLElement): { readonly ids: string[]; readonly positive: number; readonly unnamed: string[] } {
  const all = [...dialog.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]")].filter(
    (e) => !e.hasAttribute("disabled") && e.tabIndex >= 0 && e.closest("[hidden]") === null,
  );
  const unnamed = [...dialog.querySelectorAll<HTMLElement>("button")]
    .filter((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim() === "")
    .map((b) => b.id || b.className);

  return { ids: all.map((e) => e.id).filter((id) => id !== ""), positive: dialog.querySelectorAll("[tabindex]:not([tabindex='0']):not([tabindex^='-'])").length, unnamed };
}

interface Sent {
  readonly proposal: Proposal;
  readonly replaces: string | undefined;
}

async function mount(options: { initialProposal?: Proposal; replaces?: string; replacesState?: Entry["state"]; reason?: string; tooLate?: boolean; failEdit?: boolean; failPropose?: boolean } = {}) {
  const client = await fixtureClient12();
  const host = document.createElement("div");
  document.body.append(host);
  const sent: Sent[] = [];
  const calls: string[] = [];
  let closed = 0;
  const inbox = {
    propose: async (proposal: Proposal, replaces?: string): Promise<Entry> => {
      if (options.failPropose === true) {
        throw new Error("store failed");
      }
      sent.push({ proposal, replaces });

      return { itemId: `item-${String(sent.length)}` } as Entry;
    },
    withdraw: async (itemId: string): Promise<Entry> => {
      calls.push(`withdraw ${itemId}`);

      return { itemId, state: "withdrawn" } as Entry;
    },
    dismiss: async (itemId: string): Promise<void> => {
      calls.push(`dismiss ${itemId}`);
    },
    edit: async (itemId: string) => {
      calls.push(`edit ${itemId}`);
      if (options.failEdit === true) {
        throw new Error("delete failed");
      }

      return { state: "withdrawn" as const, proposal: options.tooLate === true ? null : (options.initialProposal ?? null), change: null };
    },
    entries: signal<readonly Entry[] | undefined>(undefined),
    imported: signal<readonly ImportedFile[]>([]),
    pending: signal<readonly PendingChange[]>([]),
  };
  render(
    <QuickEntry
      client={client}
      inbox={inbox}
      today="2026-11-10"
      initialProposal={options.initialProposal}
      replaces={options.replaces}
      replacesState={options.replacesState}
      reason={options.reason}
      onClose={() => {
        closed++;
      }}
    />,
    host,
  );
  await until(() => host.querySelector("#qe-amount"), "the palette");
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
  const press = async (selector: string, key: string, modifiers: KeyboardEventInit = {}): Promise<void> => {
    const element = await until(() => $<HTMLElement>(selector), selector);
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers }));
    await settle();
  };
  /** Opens a word and picks one of its options. */
  const pickWord = async (slot: string, optionId: string): Promise<void> => {
    await click(`#qe-word-${slot}`);
    await until(() => $("#qe-word-input"), "the word's input");
    await click(`#qe-options [data-option-id="${optionId}"]`);
  };
  const active = (): string | null => $("#qe-word-input")?.closest<HTMLElement>("[data-word]")?.dataset["word"] ?? null;
  const done = (): void => {
    render(null, host);
    host.remove();
  };

  live.push(done);

  return { host, $, type, click, press, pickWord, active, sent, calls, done, closed: () => closed };
}

describe("quick entry, add mode", () => {
  scenario("opens modally on the amount and shows the fields each type needs", async () => {
    const form = await mount();
    const dialog = form.$<HTMLDialogElement>("#quick-entry")!;
    expect(dialog.open).toBe(true);
    expect(dialog.dataset["mode"]).toBe("add");
    expect(document.activeElement?.id).toBe("qe-amount");
    const has = (slot: string): boolean => form.$(`#qe-word-${slot}`) !== null;
    expect([has("payee"), has("category"), has("account"), has("date"), has("toAccount")]).toEqual([true, true, true, true, false]);
    await form.click("#qe-type-refund");
    expect([has("payee"), has("category"), has("toAccount")]).toEqual([true, true, false]);
    await form.click("#qe-type-transfer");
    expect([has("payee"), has("category"), has("account"), has("toAccount"), has("toAmount")]).toEqual([false, false, true, true, false]);
    // The amount received is asked only when the currencies differ.
    await form.pickWord("toAccount", savings);
    expect(has("toAmount")).toBe(false);
    await form.pickWord("toAccount", wallet);
    expect(has("toAmount")).toBe(true);
    expect(form.active()).toBe("toAmount");
    form.done();
  });

  scenario("suggests the category the payee had last time and skips to the account", async () => {
    const form = await mount();
    await form.click("#qe-word-payee");
    await form.type("#qe-word-input", "supermarket al");
    const option = await until(() => form.$<HTMLElement>(`#qe-options [data-option-id="${supermarketAlfa}"]`), "the payee match");
    option.click();
    await settle();
    expect(form.$("#qe-word-payee")!.textContent).toBe("Supermarket Alfa");
    expect(form.$("#qe-word-category")!.textContent).toBe("Groceries");
    expect(form.$("#qe-word-category .qe-suggested") !== null).toBe(true);
    // The category word is skipped: the account word is next.
    expect(form.active()).toBe("account");
    form.done();
  });

  scenario("offers to create a payee that does not exist", async () => {
    const form = await mount();
    await form.click("#qe-word-payee");
    await form.type("#qe-word-input", "Brand New Shop");
    expect((await until(() => form.$(`[data-option-id="${createOptionId}"]`), "the create option")).textContent).toBe("Create “Brand New Shop”");
    form.$<HTMLElement>(`[data-option-id="${createOptionId}"]`)!.click();
    await settle();
    expect(form.$("#qe-word-payee")!.textContent).toBe("Brand New Shop");
    // No suggestion for a new payee: the category word is next.
    expect(form.active()).toBe("category");
    form.done();
  });

  scenario("shows the error, marks the failing word and sends nothing", async () => {
    const form = await mount();
    await form.pickWord("category", groceries);
    await form.type("#qe-amount", "0");
    await form.click("#qe-send");
    expect(form.$("#qe-error")!.textContent).toBe("Enter an amount greater than zero.");
    expect(form.$("#qe-amount")!.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement?.id).toBe("qe-amount");
    expect(form.sent.length).toBe(0);
    // A missing category marks its word and opens it.
    await form.type("#qe-amount", "5");
    await form.click("#qe-type-income");
    await form.click("#qe-send");
    expect(form.$("#qe-error")!.textContent).toBe("Choose a category.");
    expect(form.$("#qe-word-input")!.getAttribute("aria-invalid")).toBe("true");
    expect(form.active()).toBe("category");
    expect(form.sent.length).toBe(0);
    form.done();
  });

  scenario("sends a valid entry, then keeps the type, date and account and clears the rest", async () => {
    const form = await mount();
    await form.click("#qe-type-income");
    await form.pickWord("date", "2026-11-08");
    await form.click("#qe-word-payee");
    await form.type("#qe-word-input", "Freelance");
    form.$<HTMLElement>(`[data-option-id="${createOptionId}"]`)!.click();
    await settle();
    await form.pickWord("category", salary);
    await form.type("#qe-amount", "1.200,00");
    await form.type("#qe-note", "invoice 12");
    await form.click("#qe-send");
    await until(() => (form.sent.length === 1 ? true : null), "the proposal");
    const t = form.sent[0]!.proposal.transaction;
    expect([t.amount_minor, t.type, t.payee_name, t.note, t.transaction_date]).toEqual([120000, "income", "Freelance", "invoice 12", "2026-11-08"]);
    expect(form.sent[0]!.replaces).toBe(undefined);
    await until(() => ((form.$<HTMLInputElement>("#qe-amount")!.value === "") ? true : null), "the cleared amount");
    expect(form.$("#qe-type-income")!.getAttribute("aria-checked")).toBe("true");
    expect(form.$("#qe-word-date")!.textContent).not.toBe("Today");
    expect(form.$("#qe-word-account")!.textContent).toBe("Current account");
    expect([form.$<HTMLInputElement>("#qe-note")!.value, form.$("#qe-word-payee")!.textContent]).toEqual(["", "payee"]);
    expect(form.$("#quick-entry")!.hasAttribute("open")).toBe(true);
    expect(form.$("#qe-add-another")!.parentElement!.textContent).toBe("Add another · 1 sent");
    expect(form.closed()).toBe(0);
    form.done();
  });

  scenario("closes after sending when Add another is off", async () => {
    const form = await mount();
    await form.click("#qe-add-another");
    try {
      await form.pickWord("category", groceries);
      await form.type("#qe-amount", "3");
      await form.click("#qe-send");
      await until(() => (form.closed() === 1 ? true : null), "the palette closing");
      expect(form.sent.length).toBe(1);
    } finally {
      // Add another is kept for the session: put it back.
      const again = await mount();
      await again.click("#qe-add-another");
      expect(again.$<HTMLInputElement>("#qe-add-another")!.checked).toBe(true);
      again.done();
    }
    form.done();
  });

  scenario("closes on Escape, and the first Escape only closes an open word", async () => {
    const form = await mount();
    await form.click("#qe-word-category");
    const dialog = form.$<HTMLDialogElement>("#quick-entry")!;
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    await settle();
    expect(form.active()).toBe(null);
    expect(form.closed()).toBe(0);
    expect(dialog.open).toBe(true);
    expect(document.activeElement?.id).toBe("qe-amount");
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    await until(() => (form.closed() === 1 ? true : null), "the palette closing");
    form.done();
  });

  scenario("walks the words with Tab, and on to the note", async () => {
    const form = await mount();
    const order: string[] = [];
    await form.press("#qe-amount", "Tab");
    order.push(form.active() ?? "none");
    for (let i = 0; i < 3; i++) {
      await form.press("#qe-word-input", "Tab");
      order.push(form.active() ?? "none");
    }
    expect(order).toEqual(["payee", "category", "account", "date"]);
    await form.press("#qe-word-input", "Tab");
    expect(form.active()).toBe(null);
    expect(document.activeElement?.id).toBe("qe-note");
    // Shift+Tab goes back through the words.
    await form.press("#qe-note", "Tab", { shiftKey: true });
    expect(form.active()).toBe("date");
    await form.press("#qe-word-input", "Tab", { shiftKey: true });
    expect(form.active()).toBe("account");
    form.done();
  });

  scenario("picks with Enter and moves on; Enter on an untouched word keeps its value", async () => {
    const form = await mount();
    await form.press("#qe-amount", "Enter");
    expect(form.active()).toBe("payee");
    await form.type("#qe-word-input", "supermarket al");
    await form.press("#qe-word-input", "Enter");
    expect(form.$("#qe-word-payee")!.textContent).toBe("Supermarket Alfa");
    // The payee's category filled itself in, so the account is next.
    expect(form.active()).toBe("account");
    const account = form.$("#qe-word-account")!.textContent;
    // Arrow down moves the highlight; Enter then picks that option.
    await form.press("#qe-word-input", "ArrowDown");
    await form.press("#qe-word-input", "Enter");
    expect(form.$("#qe-word-account")!.textContent).not.toBe(account);
    expect(form.active()).toBe("date");
    // Nothing typed, nothing moved: the date stays and the note is next.
    await form.press("#qe-word-input", "Enter");
    expect(form.$("#qe-word-date")!.textContent).toBe("Today");
    expect(form.active()).toBe(null);
    expect(document.activeElement?.id).toBe("qe-note");
  });

  scenario("splits across categories and shows what is left", async () => {
    const form = await mount();
    await form.type("#qe-amount", "10");
    await form.pickWord("category", splitOptionId);
    await until(() => form.$("#qe-leg-1-amount"), "the split legs");
    expect(form.$("#qe-word-category")!.textContent).toBe("Split · 2 parts");
    expect(form.$("#qe-split-left")!.textContent).toBe("€10.00 left to assign");
    const choose = async (n: number, category: string): Promise<void> => {
      const select = form.$<HTMLSelectElement>(`#qe-leg-${String(n)}-category`)!;
      select.value = category;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();
    };
    await choose(0, groceries);
    await choose(1, dining);
    await form.type("#qe-leg-0-amount", "6");
    await form.type("#qe-leg-1-amount", "5");
    expect(form.$("#qe-split-left")!.textContent).toBe("€1.00 over the total");
    await form.type("#qe-leg-1-amount", "4");
    expect(form.$("#qe-split-left")!.textContent).toBe("Adds up to €10.00");
    await form.click("#qe-send");
    await until(() => (form.sent.length === 1 ? true : null), "the split proposal");
    expect(form.sent[0]!.proposal.transaction.split_legs.map((leg) => leg.amount_minor)).toEqual([600, 400]);
    form.done();
  });

  scenario("stops a split and keeps the first part's category", async () => {
    const form = await mount();
    await form.pickWord("category", splitOptionId);
    await until(() => form.$("#qe-leg-0-category"), "the split legs");
    const select = form.$<HTMLSelectElement>("#qe-leg-0-category")!;
    select.value = groceries;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    await form.click("#qe-split-stop");
    expect(form.$("#qe-leg-0-category")).toBe(null);
    // The category word is open again, with the first part's category picked.
    expect(form.active()).toBe("category");
    expect(form.$(`#qe-options [data-option-id="${groceries}"]`)!.getAttribute("aria-selected")).toBe("true");
    form.done();
  });

  scenario("sends on Cmd+Enter and on Ctrl+Enter", async () => {
    for (const modifiers of [{ metaKey: true }, { ctrlKey: true }]) {
      const form = await mount();
      await form.pickWord("category", groceries);
      await form.type("#qe-amount", "7,50");
      await form.press("#qe-amount", "Enter", modifiers);
      await until(() => (form.sent.length === 1 ? true : null), "the proposal");
      expect(form.sent[0]!.proposal.transaction.amount_minor).toBe(750);
      form.done();
    }
  });

  scenario("keeps the focused input across re-renders (trap T3)", async () => {
    const form = await mount();
    const amount = form.$<HTMLInputElement>("#qe-amount")!;
    amount.focus();
    for (const text of ["1", "12", "12.", "12.5"]) {
      await form.type("#qe-amount", text);
      expect(form.$("#qe-amount")).toBe(amount);
      expect(document.activeElement).toBe(amount);
    }
    await form.click("#qe-word-payee");
    const input = form.$<HTMLInputElement>("#qe-word-input")!;
    expect(document.activeElement).toBe(input);
    for (const text of ["s", "su", "sup"]) {
      await form.type("#qe-word-input", text);
      expect(form.$("#qe-word-input")).toBe(input);
      expect(document.activeElement).toBe(input);
    }
    form.done();
  });

  scenario("clicking the amount closes an open word", async () => {
    const form = await mount();
    await form.click("#qe-word-account");
    expect(form.active()).toBe("account");
    // The test page may not have focus (headless), and then focus() fires no event.
    form.$<HTMLInputElement>("#qe-amount")!.dispatchEvent(new FocusEvent("focus"));
    await settle();
    expect(form.active()).toBe(null);
    form.done();
  });

  scenario("picks tags on the tags line and removes them", async () => {
    const form = await mount();
    await form.click("#qe-word-tags");
    const first = await until(() => form.$<HTMLElement>("#qe-options [data-option-id]"), "a tag option");
    const id = first.dataset["optionId"]!;
    first.click();
    await settle();
    expect(form.$(`[data-tag-id="${id}"]`) !== null).toBe(true);
    form.$<HTMLButtonElement>(`[data-tag-id="${id}"] button[data-untag]`)!.click();
    await settle();
    expect(form.$(`[data-tag-id="${id}"]`)).toBe(null);
    form.done();
  });

  scenario("shows a toast with Undo, which withdraws what was sent", async () => {
    const toasts = document.createElement("div");
    document.body.append(toasts);
    render(<ToastRegion />, toasts);
    const form = await mount();
    await form.pickWord("category", groceries);
    await form.type("#qe-amount", "2");
    await form.click("#qe-send");
    await until(() => (form.sent.length === 1 ? true : null), "the proposal");
    const undo = await until(() => document.querySelector<HTMLButtonElement>('#toast button[data-action="undo"]'), "the Undo button");
    undo.click();
    await until(() => (form.calls.length === 2 ? true : null), "the withdrawal");
    expect(form.calls).toEqual(["withdraw item-1", "dismiss item-1"]);
    render(null, toasts);
    toasts.remove();
    form.done();
  });

  scenario("keeps the palette open and says so when the store fails", async () => {
    const form = await mount({ failPropose: true });
    await form.pickWord("category", groceries);
    await form.type("#qe-amount", "2");
    await form.click("#qe-send");
    await until(() => form.$("#qe-error")!.textContent !== "", "the error");
    expect(form.$("#qe-error")!.textContent).toBe("This entry could not be stored in this browser. Try again.");
    expect(form.closed()).toBe(0);
    expect(form.$<HTMLButtonElement>("#qe-send")!.disabled).toBe(false);
    form.done();
  });
});

// A waiting expense of 7.00 at Kiosk.
const kiosk: Proposal = {
  kind: "transaction.create",
  v: 1,
  transaction: {
    type: "expense",
    account_id: current,
    amount_minor: 700,
    currency: "EUR",
    transaction_date: "2026-11-09",
    category_id: groceries,
    split_legs: [],
    payee_id: null,
    payee_name: "Kiosk",
    note: null,
    tag_ids: [],
    to_account_id: null,
    to_amount_minor: null,
    to_currency: null,
  },
};

describe("quick entry, correcting a waiting entry", () => {
  scenario("starts from the proposal, replaces the earlier item and shows no Undo", async () => {
    const form = await mount({ initialProposal: kiosk, replaces: "old-item", replacesState: "sent" });
    expect(form.$<HTMLDialogElement>("#quick-entry")!.dataset["mode"]).toBe("entry");
    expect(form.$<HTMLInputElement>("#qe-amount")!.value).toBe("7.00");
    expect(form.$("#qe-word-payee")!.textContent).toBe("Kiosk");
    expect(form.$("#qe-add-another")).toBe(null);
    await form.type("#qe-amount", "7,50");
    await form.click("#qe-send");
    await until(() => (form.sent.length === 1 ? true : null), "the proposal");
    expect(form.sent[0]!.replaces).toBe("old-item");
    // Opening took nothing back; Send did, then proposed the new entry (QD3).
    expect(form.calls).toEqual(["edit old-item"]);
    expect(form.sent[0]!.proposal.transaction.amount_minor).toBe(750);
    await until(() => (form.closed() === 1 ? true : null), "closing");
    form.done();
  });

  scenario("leaves the waiting entry alone until Send, and sends on its own when the phone took it", async () => {
    const waiting = await mount({ initialProposal: kiosk, replaces: "old-item", replacesState: "sent" });
    expect(waiting.$("#qe-entry-banner")!.textContent).toBe("This entry is still waiting for your iPhone. Sending replaces it.");
    await waiting.click("#qe-close");
    await until(() => (waiting.closed() === 1 ? true : null), "closing");
    expect(waiting.calls).toEqual([]);
    expect(waiting.sent.length).toBe(0);
    waiting.done();

    const late = await mount({ initialProposal: kiosk, replaces: "old-item", replacesState: "sent", tooLate: true });
    await late.click("#qe-send");
    await until(() => (late.sent.length === 1 ? true : null), "the proposal");
    expect(late.sent[0]!.replaces).toBe(undefined);
    await until(() => (late.closed() === 1 ? true : null), "closing");
    late.done();
  });

  scenario("shows entry.failed and sends nothing when withdrawing the waiting entry rejects (F-12)", async () => {
    const form = await mount({ initialProposal: kiosk, replaces: "old-item", replacesState: "sent", failEdit: true });
    await form.click("#qe-send");
    await until(() => ((form.$("#qe-error")?.textContent ?? "") !== "" ? true : null), "the failure message");
    expect(form.calls).toEqual(["edit old-item"]);
    expect(form.sent.length).toBe(0);
    expect(form.closed()).toBe(0);
    expect(form.$("#qe-error")!.textContent).toBe("This entry could not be stored in this browser. Try again.");
    form.done();
  });

  scenario("opens on the word the phone refused, and says why", async () => {
    const form = await mount({ initialProposal: kiosk, replaces: "old-item", replacesState: "invalid", reason: "category_unavailable" });
    expect(form.$("#qe-entry-banner")!.textContent).toBe("Your iPhone didn't add this. The category is archived, unknown, or of the wrong kind. Fix it and send it again.");
    await until(() => form.$("#qe-word-input"), "the open word");
    expect(form.active()).toBe("category");
    expect(form.$("#qe-word-input")!.getAttribute("aria-invalid")).toBe("true");
    form.done();
    const withdrawn = await mount({ initialProposal: kiosk, replaces: "old-item", replacesState: "withdrawn" });
    expect(withdrawn.$("#qe-entry-banner")!.textContent).toBe("You withdrew this entry. Sending makes it a new entry again.");
    withdrawn.done();
  });
});

describe("undoing a send", () => {
  it("withdraws each item and dismisses those that came back withdrawn", async () => {
    const calls: string[] = [];
    await undoSent(
      {
        withdraw: async (itemId) => ({ itemId, state: itemId === "b" ? "processed" : "withdrawn" }) as Entry,
        dismiss: async (itemId) => {
          calls.push(`dismiss ${itemId}`);
        },
      },
      ["a", "b"],
    );
    expect(calls).toEqual(["dismiss a"]);
  });

  scenario("keeps a natural tab order and names every icon-only button", async () => {
    const q = await mount();
    const { ids, positive, unnamed } = reachable(q.$("#quick-entry")!);
    expect(positive).toBe(0);
    expect(unnamed).toEqual([]);
    expect(ids).toEqual([
      "qe-type-expense", "qe-type-income", "qe-type-refund", "qe-type-transfer", "qe-close", "qe-amount",
      "qe-word-payee", "qe-word-category", "qe-word-account", "qe-word-date", "qe-note", "qe-word-tags", "qe-add-another", "qe-send",
    ]);
  });
});
