import { render } from "preact";
import { changeLines, lineText, namesFrom, sameChangeKey } from "../edit/describe";
import { readChoices } from "../entry/choices";
import { type Entry, type ImportedFile, InboxClient, type Transport } from "../inbox/client";
import { processedPatienceMs } from "../inbox/outbox";
import { fixtureClient13 } from "../reports/fixture";
import type { ChangeProposal } from "../spec/changes";
import type { Proposal } from "../spec/proposal";
import { describe, expect, it } from "../test/runner";
import { WaitingChip, WaitingPanel } from "./WaitingPanel";

// The rows tests were ported from edit/EditPanel.test.tsx (Q4) and folded in here (Q5).
const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const current = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2";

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

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

/** A plain expense of the fixture: no receipt, no linked refund, on an open account, unsplit. */
async function plainExpense(): Promise<{ id: string; revision: number }> {
  const client = await fixtureClient13();
  const rows = await client.queryObjects(
    `SELECT t.id, t.semantic_revision FROM transactions t
     JOIN user_accounts a ON a.id = t.account_id AND a.is_archived = 0
     WHERE t.type = 'expense' AND t.linked_transaction_id IS NULL AND t.category_id = ?
       AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM transactions x WHERE x.linked_transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)
     ORDER BY t.id LIMIT 1`,
    [groceries],
  );
  const row = rows[0]!;

  return { id: String(row["id"]), revision: Number(row["semantic_revision"]) };
}

function entry(itemId: string, state: Entry["state"], extra: Partial<Entry> = {}): Entry {
  return { itemId, createdAtMs: 1, updatedAtMs: 1, state, reason: null, proposal: null, change: null, file: null, ...extra };
}

const proposal = (categoryId: string | null): Proposal => ({
  kind: "transaction.create",
  v: 1,
  transaction: {
    type: "expense",
    account_id: current,
    amount_minor: 700,
    currency: "EUR",
    transaction_date: "2026-11-09",
    category_id: categoryId,
    split_legs: [],
    payee_id: null,
    payee_name: "Kiosk",
    note: null,
    tag_ids: [],
    to_account_id: null,
    to_amount_minor: null,
    to_currency: null,
  },
});

const note = (id: string, revision: number): ChangeProposal => ({
  type: "update",
  update: { transaction_id: id, base_semantic_revision: revision, base: { note: { note: "old" } }, changes: { note: { note: "new" } } },
});

/** A fake outbox over the worker's message protocol: it records what the UI asks for. */
function fakeInbox(entries: Entry[]) {
  const calls: string[] = [];
  const transport = (async (request: { type: string; [key: string]: unknown }) => {
    if (request.type !== "inbox.list") {
      calls.push(`${request.type} ${String(request["itemId"] ?? "")}`.trim());
    }
    const id = String(request["itemId"] ?? "");
    switch (request.type) {
      case "inbox.withdraw":
        return { type: request.type, entry: entry(id, "withdrawn") };
      case "inbox.dismiss":
      case "inbox.dismissImported":
        return { type: request.type };
      default:
        return { type: request.type, entries, pending: [] };
    }
  }) as Transport;
  const inbox = new InboxClient(transport, { onErase: () => undefined });
  inbox.entries.value = entries;

  return { inbox, calls };
}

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

async function mountPanel(entries: Entry[], options: { full?: boolean } = {}) {
  const client = await fixtureClient13();
  const fake = fakeInbox(entries);
  if (options.full === true) {
    fake.inbox.status.value = { full: true, retry: false };
  }
  const host = document.createElement("div");
  document.body.append(host);
  const edited: { entries: string[]; changes: unknown[] } = { entries: [], changes: [] };
  render(
    <WaitingPanel
      inbox={fake.inbox}
      client={client}
      onClose={() => undefined}
      onEditEntry={(e) => edited.entries.push(e.itemId)}
      onEditChange={(request) => edited.changes.push(request)}
    />,
    host,
  );
  live.push(() => {
    render(null, host);
    host.remove();
  });
  await until(() => host.querySelector<HTMLDialogElement>("#waiting-panel")?.open, "the open panel");
  const $ = <E extends Element>(selector: string): E | null => host.querySelector<E>(selector);
  const item = (id: string): HTMLElement | null => $<HTMLElement>(`[data-item-id="${id}"]`);
  const press = async (id: string, action: string): Promise<void> => {
    (await until(() => item(id)?.querySelector<HTMLElement>(`button[data-action="${action}"]`), `${action} of ${id}`)).click();
    await settle();
  };

  return { host, $, item, press, calls: fake.calls, edited, inbox: fake.inbox };
}

const importedFile = (itemId: string): ImportedFile => ({ itemId, file: { name: "statement-2026-11.pdf", media_type: "application/pdf", size: 31_207 }, importedAtMs: 5 });

function chipText(entries: Entry[], imported: ImportedFile[] = []): string | null {
  const host = document.createElement("div");
  render(<WaitingChip entries={entries} imported={imported} open={false} onOpen={() => undefined} />, host);
  const text = host.querySelector("#waiting-chip")?.textContent ?? null;
  render(null, host);

  return text;
}

describe("the waiting chip", () => {
  it("counts what waits and what was not added, and shows withdrawn only when nothing else is there", () => {
    expect(chipText([])).toBe(null);
    expect(chipText([entry("a", "queued"), entry("b", "sent"), entry("c", "processed")])).toBe("3 waiting");
    expect(chipText([entry("a", "sent")])).toBe("1 waiting");
    expect(chipText([entry("a", "sent"), entry("b", "invalid")])).toBe("1 waiting · 1 not added");
    expect(chipText([entry("a", "declined"), entry("b", "failed"), entry("c", "conflicted"), entry("d", "withdrawn")])).toBe("3 not added");
    expect(chipText([entry("a", "withdrawn"), entry("b", "withdrawn")])).toBe("2 withdrawn");
  });

  it("shows imported files when nothing waits or needs attention", () => {
    expect(chipText([], [importedFile("i1")])).toBe("1 imported");
    expect(chipText([entry("a", "withdrawn")], [importedFile("i1"), importedFile("i2")])).toBe("2 imported");
    expect(chipText([entry("a", "sent")], [importedFile("i1")])).toBe("1 waiting");
  });
});

describe("the waiting panel", () => {
  scenario("lists the entries that need attention first, then active ones, then withdrawn; newest first", async () => {
    const panel = await mountPanel([
      entry("old-sent", "sent", { createdAtMs: 1 }),
      entry("withdrawn", "withdrawn", { createdAtMs: 9 }),
      entry("new-sent", "sent", { createdAtMs: 5 }),
      entry("declined", "declined", { createdAtMs: 2 }),
    ]);
    expect([...panel.host.querySelectorAll("#waiting-section > li")].map((li) => (li as HTMLElement).dataset["itemId"])).toEqual(["declined", "new-sent", "old-sent", "withdrawn"]);
    expect(panel.$("#waiting-heading")!.textContent).toBe("Waiting for your iPhone (4)");
  });

  scenario("reads a new entry as the palette's sentence, with a missing category in red", async () => {
    const panel = await mountPanel([entry("a", "sent", { proposal: proposal(groceries) }), entry("b", "invalid", { proposal: proposal(null), reason: "category_unavailable" })]);
    const sentence = await until(() => panel.item("a")?.querySelector(".w-main")?.textContent?.includes("Groceries") && panel.item("a")!.querySelector(".w-main")!.textContent, "the sentence");
    expect(/^−€7\.00 at Kiosk for Groceries from .+ · .+$/.test(String(sentence))).toBe(true);
    const missing = await until(() => panel.item("b")?.querySelector("b.missing"), "the missing word");
    expect(missing.textContent).toBe("no category");
    expect(panel.item("b")!.querySelector(".waiting-reason")!.textContent).toBe("The category is archived, unknown, or of the wrong kind.");
    expect(panel.item("b")!.querySelector(".state-badge")!.textContent).toBe("Not added");
  });

  scenario("opens the palette for Edit and Edit and send again without touching the entry", async () => {
    const row = await plainExpense();
    const panel = await mountPanel([
      entry("sent", "sent", { proposal: proposal(groceries) }),
      entry("refused", "invalid", { proposal: proposal(null), reason: "category_unavailable" }),
      entry("update", "sent", { change: note(row.id, row.revision) }),
    ]);
    await panel.press("sent", "edit");
    await panel.press("refused", "editAgain");
    await panel.press("update", "edit");
    expect(panel.edited.entries).toEqual(["sent", "refused"]);
    expect(panel.edited.changes).toEqual([{ transactionId: row.id, mode: "edit", waitingItemId: "update" }]);
    expect(panel.calls).toEqual([]);
  });

  scenario("withdraws and dismisses through the client, and says what happened", async () => {
    const panel = await mountPanel([entry("a", "sent", { proposal: proposal(groceries) }), entry("b", "declined", { proposal: proposal(groceries) })]);
    await panel.press("a", "withdraw");
    expect(panel.calls).toEqual(["inbox.withdraw a"]);
    expect(panel.$("#waiting-notice")!.textContent).toBe("Withdrawn. If your iPhone already fetched it, it may still be added.");
    await panel.press("b", "dismiss");
    expect(panel.calls).toEqual(["inbox.withdraw a", "inbox.dismiss b"]);
  });

  scenario("asks before dismissing a processed entry", async () => {
    const panel = await mountPanel([entry("p", "processed", { updatedAtMs: Date.now() - processedPatienceMs - 1000, proposal: proposal(groceries) })]);
    await panel.press("p", "dismiss");
    expect(panel.calls).toEqual([]);
    expect(panel.$("#waiting-confirm-p")!.textContent).toBe("Your iPhone took this entry but no result came back. It may already be in the ledger.");
    expect(panel.item("p")!.querySelector('button[data-action="dismiss"]')!.textContent).toBe("Dismiss anyway");
    await panel.press("p", "cancel");
    expect(panel.$("#waiting-confirm-p")).toBe(null);
    await panel.press("p", "dismiss");
    await panel.press("p", "dismiss");
    expect(panel.calls).toEqual(["inbox.dismiss p"]);
  });

  scenario("shows a file by its name, type and size, with withdraw only, and the reason a file was not imported", async () => {
    const file = { name: "statement-2026-10.pdf", media_type: "application/pdf" as const, size: 312_456 };
    const panel = await mountPanel([
      entry("file-sent", "sent", { file }),
      entry("file-missing", "invalid", { file: { ...file, name: "bank.csv", media_type: "text/csv", size: 900 }, reason: "file_missing" }),
    ]);
    const sent = panel.item("file-sent")!;
    expect(sent.dataset["kind"]).toBe("file");
    expect(sent.querySelector("[data-file-name]")?.textContent).toBe("statement-2026-10.pdf");
    expect(sent.textContent?.includes("PDF statement")).toBe(true);
    expect(sent.textContent?.includes("305 KB")).toBe(true);
    expect([...sent.querySelectorAll<HTMLElement>("button[data-action]")].map((b) => b.dataset["action"]).join(",")).toBe("withdraw");
    const missing = panel.item("file-missing")!;
    expect(missing.textContent?.includes("CSV file")).toBe(true);
    expect(missing.textContent?.includes("The file didn't reach your iPhone. Drop it again.")).toBe(true);
    expect([...missing.querySelectorAll<HTMLElement>("button[data-action]")].map((b) => b.dataset["action"]).join(",")).toBe("dismiss");
    await panel.press("file-sent", "withdraw");
    expect(panel.calls.includes("inbox.withdraw file-sent")).toBe(true);
  });

  scenario("shows a file the phone imported as a short-lived row with Dismiss only", async () => {
    const panel = await mountPanel([entry("file-sent", "sent", { file: { name: "bank.csv", media_type: "text/csv", size: 900 } })]);
    panel.inbox.imported.value = [importedFile("file-imported")];
    const row = await until(() => panel.item("file-imported"), "the imported row");
    expect(row.dataset["state"]).toBe("imported");
    expect(row.dataset["kind"]).toBe("file");
    expect(row.querySelector("[data-file-name]")?.textContent).toBe("statement-2026-11.pdf");
    expect(row.querySelector(".state-badge")?.textContent).toBe("Imported on your iPhone");
    expect([...row.querySelectorAll<HTMLElement>("button[data-action]")].map((b) => b.dataset["action"]).join(",")).toBe("dismiss");
    expect(panel.$("#waiting-heading")?.textContent).toBe("Waiting for your iPhone (2)");
    // A positive control: the waiting file is still listed beside it.
    expect(panel.item("file-sent")?.dataset["state"]).toBe("sent");
    await panel.press("file-imported", "dismiss");
    expect(panel.calls.includes("inbox.dismissImported file-imported")).toBe(true);
  });

  scenario("shows the full banner and the empty state", async () => {
    const full = await mountPanel([entry("a", "queued", { proposal: proposal(groceries) })], { full: true });
    expect(full.$("#waiting-full")!.textContent).toBe("Your iPhone has to review the waiting entries before more can be sent.");
    const none = await mountPanel([]);
    expect(none.$("#waiting-empty")!.textContent).toBe("Nothing is waiting. Your iPhone has everything.");
    expect(none.$("#waiting-section")).toBe(null);
  });

  scenario("groups identical changes with group actions only", async () => {
    const row = await plainExpense();
    const panel = await mountPanel([
      entry("g1", "sent", { change: { type: "delete", delete: { transaction_id: "X1", base_semantic_revision: 1 } } }),
      entry("g2", "sent", { change: { type: "delete", delete: { transaction_id: "X2", base_semantic_revision: 1 } } }),
      entry("n1", "sent", { change: note(row.id, row.revision) }),
    ]);
    const group = panel.item("g1")!;
    expect(group.dataset["group"]).toBe("2");
    expect(panel.item("g2")).toBe(null);
    expect(group.querySelector(".waiting-title")!.textContent).toBe("2 deletions");
    expect(group.querySelector(".w-kind")!.textContent).toBe("Bulk");
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Withdraw all"]);
    await panel.press("g1", "withdraw");
    expect(panel.calls).toEqual(["inbox.withdraw g1", "inbox.withdraw g2"]);
  });
});

describe("the waiting rows of each kind", () => {
  scenario("say what will change, group identical changes and say when the phone moved past them", async () => {
    const client = await fixtureClient13();
    const row = await plainExpense();
    const names = namesFrom(await readChoices(client));
    expect(changeLines(note(row.id, row.revision), names).map(lineText)).toEqual(["Note: old → new"]);
    expect(changeLines(note(row.id, row.revision), names, false).map(lineText)).toEqual(["Note → new"]);
    expect(sameChangeKey(note("A", 1))).toBe(sameChangeKey(note("B", 7)));

    const panel = await mountPanel([
      entry("u1", "sent", { change: note(row.id, row.revision + 1) }),
      entry("g1", "sent", { change: { type: "delete", delete: { transaction_id: "X1", base_semantic_revision: 1 } } }),
      entry("g2", "sent", { change: { type: "delete", delete: { transaction_id: "X2", base_semantic_revision: 1 } } }),
      entry("r1", "conflicted", { change: { type: "review", review: { transaction_id: row.id, dismiss: ["missing_payee", "possible_duplicate"] } } }),
    ]);
    const lines = await until(() => panel.item("u1")?.querySelector(".waiting-lines"), "the words of the update");
    expect(lines.textContent).toBe("Note: old → new");
    expect(panel.item("u1")!.querySelector(".waiting-moved")!.textContent).toBe("Changed on your iPhone since; your iPhone will ask you.");
    expect(panel.item("u1")!.querySelector(".w-kind")!.textContent).toBe("Change");
    expect([...panel.item("u1")!.querySelectorAll("button")].map((b) => b.dataset["action"])).toEqual(["withdraw", "edit"]);
    expect(panel.item("g1")!.dataset["group"]).toBe("2");
    expect(panel.item("r1")!.querySelector(".waiting-lines")!.textContent).toBe("No payee neededNot a duplicate");
    expect(panel.item("r1")!.querySelector(".state-badge")!.textContent).toBe("Kept as it is on your iPhone");
    expect(panel.item("r1")!.querySelector(".w-kind")!.textContent).toBe("Review");
    expect([...panel.item("r1")!.querySelectorAll("button")].map((b) => b.dataset["action"])).toEqual(["dismiss"]);
  });
});
