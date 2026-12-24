import { signal } from "@preact/signals";
import { render } from "preact";
import { acceptedKind } from "../views/TransactionsView";
import { updateKind, deleteKind } from "../edit/kinds";
import { reviewKind } from "../review/ReviewView";
import type { Entry, ImportedFile } from "../inbox/client";
import type { InboxClient } from "../inbox/client";
import type { PendingChange } from "../inbox/pending";
import type { MirrorClient } from "../mirror/client";
import { dataRevision, type Loaded, type SyncState } from "../net/sync";
import { fixtureClient12, fixtureClient13 } from "../reports/fixture";
import { describe, expect, it } from "../test/runner";
import { MirrorViews } from "./App";
import { dataStatus, formatAdditions, groupedRowCounts, timingBreakdown } from "./DataPanel";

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

const loaded: Loaded = {
  version: 1,
  createdAtMs: 0,
  minor: 2,
  interfaceLanguage: "en",
  baseCurrency: "EUR",
  rowCounts: {},
  mismatches: [] as never,
  envelopeLength: 0,
  contentLength: 0,
  timings: {},
  accepts: [acceptedKind, updateKind, deleteKind],
  source: "server",
};

describe("an ingest with the app's views mounted", () => {
  it("keeps an open quick-entry palette with the typed amount and the focus", async () => {
    const client = await fixtureClient12();
    const host = document.createElement("div");
    document.body.append(host);
    const inbox = {
      propose: async (): Promise<Entry> => ({ itemId: "item-1" }) as Entry,
      withdraw: async (itemId: string): Promise<Entry> => ({ itemId, state: "withdrawn" }) as Entry,
      dismiss: async (): Promise<void> => undefined,
      entries: signal<readonly Entry[] | undefined>(undefined),
      imported: signal<readonly ImportedFile[]>([]),
      pending: signal<readonly PendingChange[]>([]),
    } as unknown as InboxClient;
    const state: SyncState = { loaded, error: undefined, offline: false };
    try {
      render(
        <MirrorViews
          client={client as unknown as MirrorClient}
          inbox={inbox}
          loaded={loaded}
          syncState={state}
          keys={{ label: "test", stage: "paired", recipientKeyId: "00", signingKeyId: "00", exportable: false }}
          persisted={true}
          onLock={() => undefined}
        />,
        host,
      );
      (await until(() => host.querySelector<HTMLElement>("#tab-transactions"), "the transactions tab")).click();
      (await until(() => host.querySelector<HTMLElement>("#entry-open"), "the add button")).click();
      const amount = await until(() => host.querySelector<HTMLInputElement>("#qe-amount"), "the amount");
      await settle();
      amount.value = "12.50";
      amount.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      amount.focus();
      amount.setSelectionRange(2, 2);
      const dialog = host.querySelector<HTMLDialogElement>("#quick-entry")!;

      for (let i = 0; i < 2; i++) {
        dataRevision.value++;
        await settle(150);
      }

      expect(host.querySelector("#quick-entry")).toBe(dialog);
      expect(dialog.open).toBe(true);
      expect(host.querySelector("#qe-amount")).toBe(amount);
      expect(amount.value).toBe("12.50");
      expect(document.activeElement).toBe(amount);
      expect(amount.selectionStart).toBe(2);
    } finally {
      render(null, host);
      host.remove();
    }
  });
});

describe("the Needs review tab's count", () => {
  it("drops by one for a transaction with a waiting answer and returns when it is withdrawn", async () => {
    const client = await fixtureClient13();
    const host = document.createElement("div");
    document.body.append(host);
    const pending = signal<readonly PendingChange[]>([]);
    const inbox = {
      propose: async (): Promise<Entry> => ({ itemId: "item-1" }) as Entry,
      withdraw: async (itemId: string): Promise<Entry> => ({ itemId, state: "withdrawn" }) as Entry,
      dismiss: async (): Promise<void> => undefined,
      entries: signal<readonly Entry[] | undefined>(undefined),
      imported: signal<readonly ImportedFile[]>([]),
      pending,
    } as unknown as InboxClient;
    const review: Loaded = { ...loaded, minor: 3, accepts: [acceptedKind, updateKind, deleteKind, reviewKind] };
    const state: SyncState = { loaded: review, error: undefined, offline: false };
    const label = (): string => host.querySelector("#tab-review")?.textContent ?? "";
    try {
      render(
        <MirrorViews
          client={client as unknown as MirrorClient}
          inbox={inbox}
          loaded={review}
          syncState={state}
          keys={{ label: "test", stage: "paired", recipientKeyId: "00", signingKeyId: "00", exportable: false }}
          persisted={true}
          onLock={() => undefined}
        />,
        host,
      );
      // Off the Accounts tab at once: its charts read style variables the test page does not have.
      (await until(() => host.querySelector<HTMLElement>("#tab-review"), "the review tab")).click();
      await until(() => label().includes("(4)"), "the count of four");
      // The duplicate row of the fixture gets an answer, then the answer is withdrawn.
      pending.value = [{ itemId: "item-1", transactionId: "274CAF84-8C06-443B-B52E-D51AF227E55A", kind: "review" }];
      await until(() => label().includes("(3)"), "the count of three");
      pending.value = [];
      await until(() => label().includes("(4)"), "the count of four again");
    } finally {
      render(null, host);
      host.remove();
    }
  });
});

describe("the sidebar groups", () => {
  it("list Overview (with the Dashboard first), then Reports, then Data, with Needs review in Overview when offered", async () => {
    const client = await fixtureClient13();
    const host = document.createElement("div");
    document.body.append(host);
    const inbox = {
      propose: async (): Promise<Entry> => ({ itemId: "item-1" }) as Entry,
      withdraw: async (itemId: string): Promise<Entry> => ({ itemId, state: "withdrawn" }) as Entry,
      dismiss: async (): Promise<void> => undefined,
      entries: signal<readonly Entry[] | undefined>(undefined),
      imported: signal<readonly ImportedFile[]>([]),
      pending: signal<readonly PendingChange[]>([]),
    } as unknown as InboxClient;
    const review: Loaded = { ...loaded, minor: 3, accepts: [acceptedKind, updateKind, deleteKind, reviewKind] };
    const state: SyncState = { loaded: review, error: undefined, offline: false };
    try {
      render(
        <MirrorViews
          client={client as unknown as MirrorClient}
          inbox={inbox}
          loaded={review}
          syncState={state}
          keys={{ label: "test", stage: "paired", recipientKeyId: "00", signingKeyId: "00", exportable: false }}
          persisted={true}
          onLock={() => undefined}
        />,
        host,
      );
      (await until(() => host.querySelector<HTMLElement>("#tab-review"), "the review tab")).click();
      const groups = [...host.querySelectorAll(".tabs-group")].map((group) =>
        [group.querySelector(".tabs-heading")?.textContent ?? "-", ...[...group.querySelectorAll("[role=tab]")].map((tab) => tab.id.slice(4))].join(","),
      );
      expect(groups).toEqual([
        "Overview,dashboard,accounts,transactions,review",
        "Reports,spending,income-spending,categories,payees,flow,products",
        "-,data",
      ]);
      // A heading is text, never a control.
      for (const heading of host.querySelectorAll(".tabs-heading")) {
        expect(heading.closest("button")).toBe(null);
        expect(heading.hasAttribute("tabindex")).toBe(false);
      }
    } finally {
      render(null, host);
      host.remove();
    }
  });
});

describe("R30: DataPanel helpers", () => {
  const keys = { label: "Safari on Mac", stage: "paired" as const, recipientKeyId: "0011223344556677", signingKeyId: "8899aabbccddeeff", exportable: false };

  it("reports green only when fresh, non-exportable and persisted, else names every problem", () => {
    const now = Date.parse("2026-12-14T10:00:00Z");
    const fresh: Loaded = { ...loaded, createdAtMs: now - 3600 * 1000 };
    expect(dataStatus({ keys, persisted: true, loaded: fresh, nowMs: now })).toEqual({ ok: true, problems: [] });

    const notPersisted = dataStatus({ keys, persisted: false, loaded: fresh, nowMs: now });
    expect(notPersisted.ok).toBe(false);
    expect(notPersisted.problems.length).toBe(1);

    const stale = { ...loaded, createdAtMs: now - 3 * 24 * 3600 * 1000 };
    const allBad = dataStatus({ keys: { ...keys, exportable: true }, persisted: false, loaded: stale, nowMs: now });
    expect(allBad.ok).toBe(false);
    expect(allBad.problems.length).toBe(3);
  });

  it("excludes totalMs from timing segments and groups row counts", () => {
    const bar = timingBreakdown({ decryptMs: 2, loadMs: 8, totalMs: 12 });
    expect(bar.totalMs).toBe(12);
    expect(bar.segments.map((s) => s.step)).toEqual(["decrypt", "load"]);
    expect(bar.segments.reduce((a, s) => a + s.share, 0)).toBe(1);

    const groups = groupedRowCounts({ user_accounts: 3, categories: 8, receipts: 1, transaction_review_reasons: 2 });
    expect(groups.map((g) => g.id)).toEqual(["money", "names", "receipts", "review"]);
    expect(groups[0]?.rows[0]?.label).toBe("Accounts");
    const receipts = groupedRowCounts({ receipts: 1, products: 2, product_texts: 3, receipt_line_quantities: 4 });
    expect(receipts.map((g) => g.id)).toEqual(["receipts"]);
    expect(receipts[0]?.rows.map((row) => row.label)).toEqual(["Receipts", "Product names", "Receipt texts of products", "Quantities bought"]);
    expect(formatAdditions(0)).toBe("");
    expect(formatAdditions(5).endsWith("reporting dates, and product names and quantities included")).toBe(true);
  });
});
