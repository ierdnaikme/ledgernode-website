import { signal } from "@preact/signals";
import { render } from "preact";
import type { Entry, ImportedFile } from "../inbox/client";
import type { PendingChange } from "../inbox/pending";
import { dataRevision } from "../net/sync";
import { fixtureClient12 } from "../reports/fixture";
import type { Proposal } from "../spec/proposal";
import { describe, expect, it } from "../test/runner";
import { TransactionsView, acceptedKind } from "./TransactionsView";
import { updateKind, deleteKind } from "../edit/kinds";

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

const settle = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function mountView(entries: readonly Entry[] | undefined = undefined) {
  const client = await fixtureClient12();
  const host = document.createElement("div");
  document.body.append(host);
  const inbox = {
    propose: async (_proposal: Proposal, _replaces?: string): Promise<Entry> => ({ itemId: "item-1" }) as Entry,
    withdraw: async (itemId: string): Promise<Entry> => ({ itemId, state: "withdrawn" }) as Entry,
    dismiss: async (): Promise<void> => undefined,
    entries: signal<readonly Entry[] | undefined>(entries),
    imported: signal<readonly ImportedFile[]>([]),
    pending: signal<readonly PendingChange[]>([]),
    status: signal({ full: false, retry: false }),
  };
  render(
    <TransactionsView client={client} entry={{ accepts: true, inbox: inbox as never, kinds: [acceptedKind, updateKind, deleteKind] }} />,
    host,
  );
  await until(() => host.querySelector("tr.tx-row"), "the rows");

  return {
    host,
    done: () => {
      render(null, host);
      host.remove();
    },
  };
}

/** A new mirror snapshot arrives: the app bumps the revision, and the data underneath is read again. */
async function ingest(): Promise<void> {
  dataRevision.value++;
  await settle(150);
}

function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("an ingest while the owner works on the transactions view", () => {
  it("keeps the add palette open with its draft, focus and caret", async () => {
    const view = await mountView();
    try {
      view.host.querySelector<HTMLElement>("#entry-open")!.click();
      const amount = await until(() => view.host.querySelector<HTMLInputElement>("#qe-amount"), "the amount");
      await settle();
      typeInto(amount, "12.50");
      await settle();
      amount.focus();
      amount.setSelectionRange(2, 2);
      const dialog = view.host.querySelector<HTMLDialogElement>("#quick-entry")!;
      expect(dialog.open).toBe(true);

      await ingest();

      const after = view.host.querySelector<HTMLInputElement>("#qe-amount");
      expect(view.host.querySelector<HTMLDialogElement>("#quick-entry")).toBe(dialog);
      expect(dialog.open).toBe(true);
      expect(after).toBe(amount);
      expect(after!.value).toBe("12.50");
      expect(document.activeElement).toBe(amount);
      expect(amount.selectionStart).toBe(2);
    } finally {
      view.done();
    }
  });

  it("keeps the edit palette of a row open, and the selection and the filter builder", async () => {
    const view = await mountView();
    try {
      view.host.querySelector<HTMLInputElement>("input.tx-select")!.click();
      await settle();
      view.host.querySelector<HTMLElement>("#transactions-add-filter")!.click();
      await until(() => view.host.querySelector("#filter-builder"), "the filter builder");
      view.host.querySelector<HTMLElement>("tr.tx-row")!.click();
      const amount = await until(() => view.host.querySelector<HTMLInputElement>("#qe-amount"), "the amount");
      await settle();
      typeInto(amount, "99");
      await settle();
      const dialog = view.host.querySelector<HTMLDialogElement>("#quick-entry")!;

      await ingest();

      expect(view.host.querySelector("#quick-entry")).toBe(dialog);
      expect(dialog.open).toBe(true);
      expect(view.host.querySelector<HTMLInputElement>("#qe-amount")!.value).toBe("99");
      expect(view.host.querySelector("#filter-builder")).not.toBe(null);
      expect(view.host.querySelectorAll("input.tx-select:checked").length).toBe(1);
    } finally {
      view.done();
    }
  });
});

describe("selecting rows in the transactions view", () => {
  const boxes = (host: HTMLElement): HTMLInputElement[] => [...host.querySelectorAll<HTMLInputElement>("input.tx-select")];
  const shiftClick = (box: HTMLInputElement): void => {
    box.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
  };
  const escape = (): void => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  };

  it("shows the bar for a selection, selects a range with Shift-click, and Esc clears it", async () => {
    const view = await mountView();
    try {
      expect(view.host.querySelector("#selection-bar")).toBe(null);
      const all = boxes(view.host);
      all[1]!.click();
      await settle();
      expect(view.host.querySelector("#selection-count")!.textContent).toBe("1 selected");
      shiftClick(all[4]!);
      await settle();
      expect(boxes(view.host).filter((b) => b.checked).length).toBe(4);
      expect(view.host.querySelector("#selection-count")!.textContent).toBe("4 selected");
      expect(view.host.querySelector("#selection-all")).not.toBe(null);
      escape();
      await settle();
      expect(view.host.querySelector("#selection-bar")).toBe(null);
      expect(boxes(view.host).filter((b) => b.checked).length).toBe(0);
    } finally {
      view.done();
    }
  });

  it("X ticks the focused row, and Esc inside a field does not clear", async () => {
    const view = await mountView();
    try {
      const row = view.host.querySelector<HTMLElement>("tr.tx-row")!;
      row.focus();
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }));
      await settle();
      expect(view.host.querySelector("#selection-count")!.textContent).toBe("1 selected");
      const search = view.host.querySelector<HTMLInputElement>("#transactions-search")!;
      search.focus();
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await settle();
      expect(view.host.querySelector("#selection-bar")).not.toBe(null);
      view.host.querySelector<HTMLElement>("#selection-clear")!.click();
      await settle();
      expect(view.host.querySelector("#selection-bar")).toBe(null);
    } finally {
      view.done();
    }
  });

  it("opens the bulk palette from the bar, and the selection survives an ingest", async () => {
    const view = await mountView();
    try {
      const all = boxes(view.host);
      all[0]!.click();
      all[1]!.click();
      await settle();
      view.host.querySelector<HTMLElement>('#selection-bar [data-bulk="editNotes"]')!.click();
      await until(() => view.host.querySelector('#quick-entry[data-mode="bulk"] #qe-bulk-preview'), "the bulk palette");
      expect(view.host.querySelector("#qe-bulk-count")!.textContent).toBe("2 transactions");
      await ingest();
      expect(view.host.querySelector('#quick-entry[data-mode="bulk"]')).not.toBe(null);
      (await until(() => view.host.querySelector<HTMLElement>("#qe-cancel"), "the bulk palette's Cancel")).click();
      await settle(50);
      expect(view.host.querySelector("#quick-entry")).toBe(null);
      expect(view.host.querySelector("#selection-count")!.textContent).toBe("2 selected");
      expect(boxes(view.host).filter((b) => b.checked).length).toBe(2);
    } finally {
      view.done();
    }
  });
});

describe("focus returns to where a dialog was opened (accessibility)", () => {
  const closed = (host: HTMLElement, id: string) => until(() => host.querySelector(`#${id}`) === null, `${id} to close`);

  it("returns to the Add button after the add palette closes", async () => {
    const view = await mountView();
    try {
      const open = view.host.querySelector<HTMLElement>("#entry-open")!;
      open.click();
      await until(() => view.host.querySelector<HTMLDialogElement>("#quick-entry")?.open, "the open palette");
      (await until(() => view.host.querySelector<HTMLElement>("#qe-close"), "the close button")).click();
      await closed(view.host, "quick-entry");
      expect(document.activeElement).toBe(open);
    } finally {
      view.done();
    }
  });

  it("returns to the row after the edit palette closes on Escape", async () => {
    const view = await mountView();
    try {
      const row = view.host.querySelector<HTMLElement>("tr.tx-row")!;
      row.click();
      const dialog = await until(() => {
        const d = view.host.querySelector<HTMLDialogElement>("#quick-entry");

        return d?.open === true ? d : null;
      }, "the open palette");
      await until(() => view.host.querySelector("#qe-amount"), "the form");
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      await closed(view.host, "quick-entry");
      expect(document.activeElement).toBe(row);
    } finally {
      view.done();
    }
  });

  it("returns to the bar's action after the bulk palette is cancelled", async () => {
    const view = await mountView();
    try {
      view.host.querySelector<HTMLInputElement>("input.tx-select")!.click();
      const action = await until(() => view.host.querySelector<HTMLElement>('#selection-bar [data-bulk="editCategory"]'), "the bar action");
      action.click();
      await until(() => view.host.querySelector<HTMLDialogElement>("#quick-entry")?.open, "the open palette");
      (await until(() => view.host.querySelector<HTMLElement>("#qe-cancel"), "the bulk palette's Cancel")).click();
      await closed(view.host, "quick-entry");
      expect(document.activeElement).toBe(action);
    } finally {
      view.done();
    }
  });

  it("returns to the chip after the Waiting panel closes", async () => {
    const waiting: Entry = {
      itemId: "w1",
      createdAtMs: 1,
      updatedAtMs: 1,
      state: "sent",
      reason: null,
      file: null,
      change: null,
      proposal: {
        kind: "transaction.create",
        v: 1,
        transaction: {
          type: "expense",
          account_id: "2C2DEB60-E7D6-463C-B86F-BA9013B566A2",
          amount_minor: 700,
          currency: "EUR",
          transaction_date: "2026-11-09",
          category_id: null,
          split_legs: [],
          payee_id: null,
          payee_name: "Kiosk",
          note: null,
          tag_ids: [],
          to_account_id: null,
          to_amount_minor: null,
          to_currency: null,
        },
      },
    };
    const view = await mountView([waiting]);
    try {
      const chip = await until(() => view.host.querySelector<HTMLElement>("#waiting-chip"), "the chip");
      chip.click();
      await until(() => view.host.querySelector<HTMLDialogElement>("#waiting-panel")?.open, "the open panel");
      (await until(() => view.host.querySelector<HTMLElement>("#waiting-close"), "the close button")).click();
      await closed(view.host, "waiting-panel");
      expect(document.activeElement).toBe(chip);
    } finally {
      view.done();
    }
  });
});
