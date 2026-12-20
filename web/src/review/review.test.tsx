import { signal } from "@preact/signals";
import { render } from "preact";
import mirror13 from "../../../spec/vectors/mirror-1.3.json";
import { queryOf, readChoices } from "../entry/choices";
import type { Entry, InboxClient } from "../inbox/client";
import type { PendingChange } from "../inbox/pending";
import { MirrorClient } from "../mirror/client";
import { loadMirror } from "../mirror/load";
import { fixtureClient13 } from "../reports/fixture";
import type { ReportClient } from "../reports/run";
import type { ChangeProposal } from "../spec/changes";
import { parseMirror } from "../spec/mirror";
import { describe, expect, it } from "../test/runner";
import { type Compared, type Twin, type TwinKey, dateWindow, differingFields, loadTwins, twinIds } from "./duplicateTwins";
import { planAnswer } from "./reviewActions";
import { type ReviewItem, loadReview, reviewItemId } from "./reviewData";
import { ReviewDetail, type WaitingAnswer } from "./ReviewDetail";
import { ReviewView, reviewAvailable } from "./ReviewView";
import { openRoute, routeTo } from "../app/route";
import { ToastRegion, dismissToast } from "../app/Toast";
import { addDays } from "../quick/words";

const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
const dining = "8B8714C7-97EB-4AC3-BD20-744A6ADD4E78";
const current = "2C2DEB60-E7D6-463C-B86F-BA9013B566A2";
const all = ["transaction.create.v1", "transaction.update.v1", "transaction.delete.v1", "transaction.review.v1"];

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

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

describe("review data on mirror-1.3.json", () => {
  it("groups the active reasons, counts them and hides the dismissed one", async () => {
    const q = queryOf(await fixtureClient13());
    const groups = await loadReview(q);
    expect(groups.map((g) => `${g.reason}:${g.count}`).join(",")).toBe(
      "uncategorized:1,missing_payee:1,possible_duplicate:1,future_reason:1",
    );
    // The dismissed missing_payee row (9CD96A78...) is not listed.
    expect(groups.flatMap((g) => g.items).some((i) => i.id.startsWith("9CD96A78"))).toBe(false);
  });

  it("shows a reason it does not know generically", async () => {
    const groups = await loadReview(queryOf(await fixtureClient13()));
    const unknown = groups.find((g) => g.reason === "future_reason");
    expect(unknown?.known).toBe(false);
    expect(groups.slice(0, 3).every((g) => g.known)).toBe(true);
  });
});

describe("the one-day rule of possible duplicates", () => {
  const key = (over: Partial<TwinKey>): TwinKey => ({
    id: "A", type: "expense", date: "2026-11-10", accountId: current, currency: "EUR", amountMinor: 1250, toAccountId: null,
    toCurrency: null, toAmountMinor: null, payeeId: "P1", categoryId: groceries, splitSignature: [], ...over,
  });

  it("windows the date by one day either side", () => {
    expect(dateWindow("2026-03-01")?.join(",")).toBe("2026-02-28,2026-03-02");
    expect(dateWindow("nope")).toBe(null);
  });

  it("applies the hard filters", () => {
    const k = key({});
    expect(twinIds(k, [key({ id: "B", date: "2026-11-11" })])).toEqual(["B"]);
    expect(twinIds(k, [key({ id: "B", date: "2026-11-09" })])).toEqual(["B"]);
    expect(twinIds(k, [key({ id: "B", date: "2026-11-12" })])).toEqual([]);
    expect(twinIds(k, [key({ id: "B", amountMinor: 1251 })])).toEqual([]);
    expect(twinIds(k, [key({ id: "B", accountId: "other" })])).toEqual([]);
    expect(twinIds(k, [key({ id: "B", currency: "RON" })])).toEqual([]);
    expect(twinIds(k, [key({ id: "B", type: "income" })])).toEqual([]);
    expect(twinIds(k, [key({ id: "A" })])).toEqual([]);
  });

  it("matches by payee, else split, else category", () => {
    expect(twinIds(key({}), [key({ id: "B", payeeId: "P2" })])).toEqual([]);
    expect(twinIds(key({ payeeId: null }), [key({ id: "B", payeeId: "P2" })])).toEqual(["B"]);
    expect(twinIds(key({ payeeId: null, categoryId: dining }), [key({ id: "B", payeeId: null, categoryId: groceries })])).toEqual([]);
    expect(twinIds(key({ payeeId: null, categoryId: null }), [key({ id: "B", payeeId: null, categoryId: null })])).toEqual([]);
    const split = key({ payeeId: null, categoryId: null, splitSignature: ["a:1", "b:2"] });
    expect(twinIds(split, [key({ id: "B", payeeId: null, categoryId: null, splitSignature: ["a:1", "b:2"] })])).toEqual(["B"]);
    expect(twinIds(split, [key({ id: "B", payeeId: null, categoryId: null, splitSignature: ["a:1", "b:3"] })])).toEqual([]);
  });

  it("matches a transfer on every transfer member, and never a balance adjustment", () => {
    const tr = key({ type: "transfer", toAccountId: "T", toCurrency: "EUR", toAmountMinor: 1250, payeeId: null, categoryId: null });
    expect(twinIds(tr, [{ ...tr, id: "B" }])).toEqual(["B"]);
    expect(twinIds(tr, [{ ...tr, id: "B", toAmountMinor: 1 }])).toEqual([]);
    expect(twinIds(key({ type: "balance_adjustment" }), [key({ id: "B", type: "balance_adjustment" })])).toEqual([]);
  });

  it("compares the shown fields: a split differs from any category, the amount counts its currency", () => {
    const base: Compared = { date: "2026-11-09", payeeName: "Corner", categoryName: "Groceries", signedMinor: -1250, currency: "EUR", accountName: "Current", note: null, isSplit: false, source: "manual" };
    expect([...differingFields(base, { ...base })].join(",")).toBe("");
    expect([...differingFields(base, { ...base, isSplit: true })].join(",")).toBe("category");
    expect([...differingFields(base, { ...base, currency: "RON" })].join(",")).toBe("amount");
    expect([...differingFields(base, { ...base, note: "" })].join(",")).toBe("");
    expect([...differingFields(base, { ...base, note: "x", payeeName: null, source: "voice" })].join(",")).toBe("payee,note,source");
  });

  it("finds a twin in the fixture, and none for a row without one", async () => {
    const client = await fixtureClient13();
    const q = queryOf(client);
    const row = (await q("SELECT id, type, transaction_date, account_id, currency, amount_minor, payee_id, category_id FROM transactions WHERE type = 'expense' AND payee_id IS NOT NULL LIMIT 1"))[0]!;
    const base: TwinKey = {
      id: "someone-else", type: "expense", date: String(row["transaction_date"]), accountId: String(row["account_id"]), currency: String(row["currency"]),
      amountMinor: Number(row["amount_minor"]), toAccountId: null, toCurrency: null, toAmountMinor: null, payeeId: String(row["payee_id"]),
      categoryId: String(row["category_id"] ?? ""), splitSignature: [],
    };
    const found = await loadTwins(q, base);
    expect(found.map((t) => t.id)).toContain(String(row["id"]));
    // The comparison's extra fields come from the same row.
    const own = (await q("SELECT note, source FROM transactions WHERE id = ?", [String(row["id"])]))[0]!;
    const twin = found.find((t) => t.id === String(row["id"]))!;
    expect(twin.source).toBe(String(own["source"]));
    expect(twin.note).toBe(own["note"] === null ? null : String(own["note"]));
    expect(twin.isSplit).toBe(false);
    expect((await loadTwins(q, { ...base, id: String(row["id"]), amountMinor: 987654321 })).length).toBe(0);
    expect((await loadTwins(q, { ...base, type: "opening_balance" })).length).toBe(0);
  });
});

function item(reason: string, over: Partial<ReviewItem> = {}): ReviewItem {
  return {
    id: "TX1", reason, type: "expense", date: "2026-11-09", signedMinor: -1250, amountMinor: 1250, currency: "EUR", accountId: current,
    accountName: "Current", toAccountId: null, toAmountMinor: null, toCurrency: null, payeeId: null, payeeName: "Corner", categoryId: null,
    categoryName: null, note: null, isSplit: false, source: "manual", ...over,
  };
}

async function mountDetail(
  reason: string,
  caps = { update: true, review: true, delete: true },
  over: Partial<ReviewItem> = {},
  waiting: WaitingAnswer | null = null,
  pending: readonly PendingChange[] = [],
  twins: readonly Twin[] = [{ id: "T2", date: "2026-11-10", payeeName: "Corner", categoryName: null, signedMinor: -1250, currency: "EUR", accountName: "Current", note: null, isSplit: false, source: "bank_import" }],
) {
  const client = await fixtureClient13();
  const choices = await readChoices(client);
  const host = document.createElement("div");
  document.body.append(host);
  const answers: unknown[] = [];
  const log: string[] = [];
  render(
    <ReviewDetail
      item={item(reason, over)}
      choices={choices}
      caps={caps}
      pending={pending}
      waiting={waiting}
      twins={reason === "possible_duplicate" ? twins : undefined}
      status={null}
      today="2026-11-10"
      query={queryOf(client)}
      revision={0}
      position={{ index: 0, total: 3 }}
      onStep={(delta) => log.push(`step ${String(delta)}`)}
      onSkip={() => log.push("skip")}
      onAnswer={(a) => answers.push(a)}
      onDelete={() => log.push("delete")}
      onOpen={() => log.push("open")}
      onWithdraw={(itemId) => log.push(`withdraw ${itemId}`)}
    />,
    host,
  );
  const actions = (): string[] => [...host.querySelectorAll<HTMLElement>("[data-action]")].map((b) => b.dataset["action"] ?? "");
  const words = (): string[] => [...host.querySelectorAll<HTMLElement>("[data-review-word]")].map((b) => b.dataset["reviewWord"] ?? "");
  const picks = (kind: string): string[] => [...host.querySelectorAll<HTMLElement>(`[data-choice=${kind}]`)].map((b) => b.dataset["value"] ?? "");
  const openWord = async (word: string): Promise<HTMLElement> => {
    host.querySelector<HTMLElement>(`[data-review-word=${word}]`)!.click();

    return until(() => host.querySelector<HTMLElement>("#picker"), "the picker");
  };
  await settle();

  return { host, answers, log, actions, words, picks, openWord, done: () => { render(null, host); host.remove(); } };
}

describe("the review detail per reason", () => {
  it("an uncategorized opening balance says why it offers no category, instead of asking for one", async () => {
    const r = await mountDetail("uncategorized", undefined, { type: "opening_balance", signedMinor: 125000, amountMinor: 125000 });
    expect(r.picks("category").length).toBe(0);
    expect(r.words().length).toBe(0);
    expect(r.host.querySelector("#review-cannot")!.textContent).toContain("An opening balance takes no category");
    expect(r.host.querySelector(".rd-hint")).toBe(null);
    expect(r.host.querySelector("[data-open]") !== null).toBe(true);
    r.done();
  });

  it("uncategorized: large category choices answer at once, and Another category opens the picker", async () => {
    const r = await mountDetail("uncategorized", undefined, { categoryId: "D70604DE-89C7-4500-8CB8-5A2552658A89" });
    const offered = await until(() => (r.picks("category").length > 0 ? r.picks("category") : null), "the choices");
    expect(offered.length <= 4).toBe(true);
    expect(offered.includes("D70604DE-89C7-4500-8CB8-5A2552658A89")).toBe(false);
    expect(r.words().join(",")).toBe("category");
    expect(r.actions().length).toBe(0);
    expect(r.host.querySelector("[data-review-word=category]")!.textContent).toBe("Another category…");
    expect(r.host.querySelector(".rd-reason")!.textContent).toBe("Uncategorized");
    // The same medium date as the Transactions list.
    expect(r.host.querySelector(".r-date")!.textContent).toBe("Nov 9, 2026");
    r.host.querySelector<HTMLElement>(`[data-choice=category][data-value="${offered[0]!}"]`)!.click();
    expect(JSON.stringify(r.answers)).toBe(JSON.stringify([{ kind: "category", categoryId: offered[0] }]));
    const picker = await r.openWord("category");
    expect(picker.querySelectorAll("[data-option-id]").length > 3).toBe(true);
    // "Uncategorized Expense" is the state the flag names, so it is no answer: the picker leaves it out.
    expect(picker.querySelector('[data-option-id="D70604DE-89C7-4500-8CB8-5A2552658A89"]')).toBe(null);
    expect(picker.textContent!.includes("Uncategorized")).toBe(false);
    picker.querySelector<HTMLElement>(`[data-option-id="${groceries}"]`)!.click();
    expect(JSON.stringify(r.answers[1])).toBe(JSON.stringify({ kind: "category", categoryId: groceries }));
    await until(() => r.host.querySelector("#picker") === null, "the picker to close");
    r.done();
  });

  it("suggested_new_category answers like uncategorized, without offering its own category back", async () => {
    const r = await mountDetail("suggested_new_category", undefined, { categoryId: groceries });
    expect(r.words().join(",")).toBe("category");
    await until(() => r.picks("category").length > 0, "the choices");
    expect(r.picks("category").includes(groceries)).toBe(false);
    r.done();
  });

  it("missing_payee: pick a payee, create one by typing it, or say none is needed", async () => {
    const r = await mountDetail("missing_payee");
    expect(r.words().join(",")).toBe("payee");
    expect(r.actions().join(",")).toBe("dismiss");
    expect(r.host.textContent).toContain("No payee needed");
    const picker = await r.openWord("payee");
    const first = picker.querySelector<HTMLElement>("[data-option-id]")!;
    first.click();
    expect(JSON.stringify(r.answers)).toBe(JSON.stringify([{ kind: "payee", payee: { kind: "existing", id: first.dataset["optionId"] } }]));
    const again = await r.openWord("payee");
    const input = again.querySelector<HTMLInputElement>("input")!;
    input.value = "Brand New Shop";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const create = await until(() => again.querySelector<HTMLElement>('[data-option-id="__create"]'), "the create row");
    expect(create.textContent).toContain("Brand New Shop");
    create.click();
    expect(JSON.stringify(r.answers[1])).toBe(JSON.stringify({ kind: "payee", payee: { kind: "new", name: "Brand New Shop" } }));
    r.host.querySelector<HTMLButtonElement>("[data-action=dismiss]")!.click();
    expect(JSON.stringify(r.answers[2])).toBe(JSON.stringify({ kind: "dismiss", reason: "missing_payee" }));
    r.done();
  });

  it("low_confidence_date: the day itself is right, a day on either side, or another day", async () => {
    const r = await mountDetail("low_confidence_date");
    // Nov 9 with today Nov 10: two days before, and the one day after that is not in the future.
    expect(r.picks("date").join(",")).toBe("2026-11-07,2026-11-08,2026-11-10");
    expect(r.actions().join(",")).toBe("dismiss");
    const right = r.host.querySelector<HTMLElement>("[data-action=dismiss]")!;
    expect(right.textContent).toBe("Date is rightNov 9, 2026");
    expect(r.host.querySelector('[data-choice=date][data-value="2026-11-08"] .rd-choice-sub')!.textContent).toBe("1 day earlier");
    expect(r.host.querySelector('[data-choice=date][data-value="2026-11-07"] .rd-choice-sub')!.textContent).toBe("2 days earlier");
    expect(r.host.querySelector('[data-choice=date][data-value="2026-11-10"] .rd-choice-sub')!.textContent).toBe("1 day later");
    r.host.querySelector<HTMLElement>('[data-choice=date][data-value="2026-11-08"]')!.click();
    expect(JSON.stringify(r.answers)).toBe(JSON.stringify([{ kind: "date", date: "2026-11-08" }]));
    const picker = await r.openWord("date");
    // The row's own date does nothing; another day answers.
    picker.querySelector<HTMLElement>('[data-option-id="2026-11-09"]')!.click();
    expect(r.answers.length).toBe(1);
    const again = await r.openWord("date");
    again.querySelector<HTMLElement>('[data-option-id="2026-11-06"]')!.click();
    expect(JSON.stringify(r.answers[1])).toBe(JSON.stringify({ kind: "date", date: "2026-11-06" }));
    right.click();
    expect(JSON.stringify(r.answers[2])).toBe(JSON.stringify({ kind: "dismiss", reason: "low_confidence_date" }));
    r.done();
  });

  it("Another day lists the days around an old transaction's date, not the last two weeks", async () => {
    const r = await mountDetail("low_confidence_date", undefined, { date: "2026-03-10" });
    const picker = await r.openWord("date");
    const days = [...picker.querySelectorAll<HTMLElement>("[data-option-id]")].map((o) => o.dataset["optionId"]);
    expect(days[0]).toBe("2026-03-17");
    expect(days.includes("2026-03-10")).toBe(true);
    expect(days.length).toBe(14);
    r.done();
  });

  it("possible_duplicate: the comparison marks exactly the differing fields, then Not a duplicate and Delete", async () => {
    const r = await mountDetail("possible_duplicate");
    expect(r.actions().join(",")).toBe("dismiss,delete");
    const table = r.host.querySelector<HTMLTableElement>("#review-compare[data-twin=T2]")!;
    const rows = [...table.querySelectorAll<HTMLTableRowElement>("tbody tr")];
    expect(rows.map((row) => row.dataset["field"]).join(",")).toBe("date,payee,amount,account,category,note,source");
    expect(rows.filter((row) => row.classList.contains("diff")).map((row) => row.dataset["field"]).join(",")).toBe("date,source");
    const cells = (field: string): string => [...table.querySelectorAll(`tr[data-field=${field}] > *`)].map((c) => c.textContent).join("|");
    expect(cells("source")).toBe("Added fromDiffers|Added by hand|Bank import");
    expect(cells("date")).toBe("DateDiffers|Nov 9, 2026|Nov 10, 2026");
    expect(cells("note")).toBe("Note|—|—");
    expect(table.querySelector("thead")!.textContent).toBe("FieldThis oneLikely twin");
    expect(r.host.textContent).toContain("Not a duplicate");
    expect(r.host.querySelector("[data-action=delete]")!.textContent).toBe("Delete this one");
    r.host.querySelector<HTMLButtonElement>("[data-action=delete]")!.click();
    expect(r.log.join(",")).toBe("delete");
    r.done();
  });

  it("possible_duplicate: no twin says so, and more twins are counted", async () => {
    const none = await mountDetail("possible_duplicate", undefined, {}, null, [], []);
    expect(none.host.querySelector("#review-compare")).toBe(null);
    expect(none.host.textContent).toContain("No likely twin in the ledger.");
    none.done();
    const twin = { id: "T2", date: "2026-11-09", payeeName: "Corner", categoryName: null, signedMinor: -1250, currency: "EUR", accountName: "Current", note: null, isSplit: false, source: "manual" };
    const more = await mountDetail("possible_duplicate", undefined, {}, null, [], [twin, { ...twin, id: "T3" }, { ...twin, id: "T4" }]);
    expect(more.host.querySelectorAll("#review-compare tr.diff").length).toBe(0);
    expect(more.host.querySelector("#review-compare caption")!.textContent).toContain("every field is the same");
    expect(more.host.textContent).toContain("2 more likely twins in the ledger.");
    more.done();
  });

  it("the collision and an unknown reason offer no action", async () => {
    const collision = await mountDetail("possible_reconciled_transfer_collision");
    expect(collision.actions().length + collision.words().length).toBe(0);
    expect(collision.host.textContent).toContain("Check this on your iPhone.");
    collision.done();
    const unknown = await mountDetail("future_reason");
    expect(unknown.actions().length + unknown.words().length).toBe(0);
    expect(unknown.host.textContent).toContain("flagged this for review");
    unknown.done();
  });

  it("offers only what accepts allows, and no update on a balance row", async () => {
    const noReview = await mountDetail("missing_payee", { update: true, review: false, delete: false });
    expect(noReview.words().join(",")).toBe("payee");
    expect(noReview.actions().length).toBe(0);
    noReview.done();
    const opening = await mountDetail("uncategorized", { update: true, review: true, delete: true }, { type: "opening_balance" });
    expect(opening.words().length + opening.actions().length + opening.picks("category").length).toBe(0);
    opening.done();
  });

  it("says where it is, steps, skips and opens the palette; a choice does neither", async () => {
    const r = await mountDetail("uncategorized");
    expect(r.host.querySelector("#review-position")!.textContent).toBe("1 of 3");
    expect(r.host.querySelector<HTMLButtonElement>("[data-step=prev]")!.disabled).toBe(true);
    r.host.querySelector<HTMLButtonElement>("[data-step=next]")!.click();
    r.host.querySelector<HTMLButtonElement>("[data-skip]")!.click();
    r.host.querySelector<HTMLElement>("[data-review-word=category]")!.click();
    await until(() => r.host.querySelector("#picker"), "the picker");
    r.host.querySelector<HTMLElement>("[data-open]")!.click();
    expect(r.log.join(",")).toBe("step 1,skip,open");
    r.done();
  });

  it("a waiting answer shows what waits and Withdraw instead of the answers", async () => {
    const r = await mountDetail("missing_payee", undefined, {}, { itemId: "item-9", what: "No payee needed" });
    expect(r.host.querySelector("[data-waiting=item-9]")!.textContent).toBe("No payee needed · waiting for your iPhone");
    expect(r.words().length + r.actions().filter((a) => a !== "withdraw").length).toBe(0);
    expect(r.host.querySelector(".review-detail.done") !== null).toBe(true);
    r.host.querySelector<HTMLButtonElement>("[data-action=withdraw]")!.click();
    expect(r.log.join(",")).toBe("withdraw item-9");
    r.done();
  });

  it("shows the marker for a waiting change", async () => {
    const r = await mountDetail("uncategorized", undefined, {}, null, [{ itemId: "i", transactionId: "TX1", kind: "update" }]);
    expect(r.host.querySelector("[data-marker=TX1]")?.textContent).toBe("Change waiting for your iPhone");
    expect(r.host.querySelector("[data-marker=TX1]")?.getAttribute("aria-label")).toBe("Change waiting for your iPhone");
    r.done();
  });
});

interface Sent {
  readonly proposal: ChangeProposal;
  readonly itemId: string;
}

/** An outbox that records what is proposed and keeps `pending` and `entries` as the real one does. */
function fakeInbox() {
  const sent: Sent[] = [];
  const calls: string[] = [];
  const pending = signal<readonly PendingChange[]>([]);
  const entries = signal<readonly Entry[] | undefined>([]);
  const inbox = {
    propose: async (proposal: ChangeProposal): Promise<Entry> => {
      const itemId = `item-${String(sent.length + 1)}`;
      sent.push({ proposal, itemId });
      const id = proposal.type === "update" ? proposal.update.transaction_id : proposal.type === "delete" ? proposal.delete.transaction_id : proposal.review.transaction_id;
      const entry = { itemId, createdAtMs: 1, updatedAtMs: 1, state: "sent", reason: null, proposal: null, change: proposal } as Entry;
      pending.value = [...pending.value, { itemId, transactionId: id, kind: proposal.type }];
      entries.value = [...(entries.value ?? []), entry];

      return entry;
    },
    withdraw: async (itemId: string): Promise<Entry> => {
      calls.push(`withdraw ${itemId}`);
      pending.value = pending.value.filter((p) => p.itemId !== itemId);

      return { itemId, state: "withdrawn" } as Entry;
    },
    dismiss: async (itemId: string): Promise<void> => {
      calls.push(`dismiss ${itemId}`);
      entries.value = (entries.value ?? []).filter((e) => e.itemId !== itemId);
    },
    edit: async () => ({ state: "withdrawn" as const, proposal: null, change: null }),
    entries,
    pending,
  };

  return { inbox: inbox as unknown as InboxClient, sent, calls, pending };
}

/** mirror-1.3.json with the given plain expenses flagged for review, so a view has rows it can answer. */
async function flaggedClient(reasons: readonly string[]): Promise<{ client: MirrorClient; ids: readonly string[] }> {
  const source = await fixtureClient13();
  const rows = await source.queryObjects(
    `SELECT t.id FROM transactions t
     JOIN user_accounts a ON a.id = t.account_id AND a.is_archived = 0
     WHERE t.type = 'expense' AND t.linked_transaction_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM transactions x WHERE x.linked_transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM transaction_review_reasons r WHERE r.transaction_id = t.id)
     ORDER BY t.id LIMIT ?`,
    [reasons.length],
  );
  const ids = rows.map((r) => String(r["id"]));
  const content = structuredClone(mirror13.content) as { tables: { transaction_review_reasons: unknown[] } };
  ids.forEach((id, n) => {
    content.tables.transaction_review_reasons.push({
      transaction_id: id, reason: reasons[n], status: "active", created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z",
    });
  });
  const client = new MirrorClient();
  await loadMirror(client, parseMirror(JSON.stringify(content), 3));

  return { client, ids };
}

const live: (() => void)[] = [];

/** Whatever a test mounted is torn down even when it fails, so a modal dialog does not outlive it. */
function scenario(name: string, body: () => Promise<void>): void {
  it(name, async () => {
    try {
      await body();
    } finally {
      for (const done of live.splice(0)) {
        done();
      }
      // A pick pushed a route onto this page's history; the next test starts with none.
      openRoute(routeTo("dashboard"), { replace: true });
    }
  });
}

async function mountView(client: MirrorClient, fake: ReturnType<typeof fakeInbox>, width = "1200px") {
  const host = document.createElement("div");
  // Wide enough for the detail to sit beside the list (it opens in a sheet below 50rem).
  host.style.width = width;
  document.body.append(host);
  live.push(() => {
    render(null, host);
    host.remove();
  });
  render(<ReviewView client={client as unknown as ReportClient} inbox={fake.inbox} accepts={all} today="2026-11-10" />, host);
  await until(() => host.querySelector("#review-list"), "the list");
  const $ = <E extends Element>(selector: string): E | null => host.querySelector<E>(selector);
  /** The list row of one transaction under one reason. */
  const row = (reason: string, id: string): HTMLElement => $<HTMLElement>(`#review-list li[data-row-id="${reviewItemId(reason, id)}"]`)!;
  /** Picks a row and waits for its detail. */
  const pick = async (reason: string, id: string): Promise<HTMLElement> => {
    row(reason, id).click();

    return until(() => $<HTMLElement>(`#review-detail .review-detail[data-reason="${reason}"][data-transaction-id="${id}"]`), "the detail");
  };
  const options = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>("#review-list [role=option]")];

  return { host, $, row, pick, options };
}

describe("the review view", () => {
  scenario("lists the groups of the fixture with their counts, and unknown reasons generically", async () => {
    const view = await mountView(await fixtureClient13(), fakeInbox());
    const headings = [...view.host.querySelectorAll(".ld-group-head .rv-group-title")].map((h) => h.textContent);
    expect(headings.join("|")).toBe("Uncategorized|Missing payee|Possible duplicate|Needs review");
    const counts = [...view.host.querySelectorAll(".ld-group-head .rv-group-count")].map((h) => h.textContent);
    expect(counts.join("|")).toBe("1 to answer|1 to answer|1 to answer|1 to answer");
    expect(view.$("#review-flagged")!.textContent).toBe("4 flagged");
    const chips = [...view.host.querySelectorAll("#review-chips button")].map((b) => `${b.querySelector("span")!.textContent ?? ""}:${b.querySelector(".rv-chip-count")!.textContent ?? ""}`);
    expect(chips.join("|")).toBe("All:4|Uncategorized:1|Missing payee:1|Possible duplicate:1|Needs review:1");
    expect(view.options().length).toBe(4);
    expect(view.$("#review-open-count")!.textContent).toBe("4");
    expect(view.$("#review-progress p")!.textContent).toBe("4 to answer");
    // Nothing picked yet: the first row shows beside the list, without a route.
    expect(view.options()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(view.$("#review-detail .review-detail")!.getAttribute("data-reason")).toBe("uncategorized");
  });

  scenario("the reason chips filter the list, and a picked row a chip hides stays shown", async () => {
    const view = await mountView(await fixtureClient13(), fakeInbox());
    const first = view.options()[0]!.dataset["rowId"]!;
    view.options()[0]!.click();
    await until(() => location.hash.includes(first), "the route");
    view.$<HTMLButtonElement>("#review-chip-missing_payee")!.click();
    await until(() => view.options().length === 1, "one row");
    expect(view.options()[0]!.dataset["rowId"]!.startsWith("missing_payee.")).toBe(true);
    expect(view.$("#review-chip-missing_payee")!.getAttribute("aria-pressed")).toBe("true");
    expect(view.$("#review-detail .review-detail")!.getAttribute("data-reason")).toBe("uncategorized");
    view.$<HTMLButtonElement>("#review-chip-all")!.click();
    await until(() => view.options().length === 4, "every row");
  });

  scenario("an answer moves to the next unanswered row, and Undo brings the answered row back", async () => {
    const { client, ids } = await flaggedClient(["missing_payee", "missing_payee"]);
    const fake = fakeInbox();
    const toasts = document.createElement("div");
    document.body.append(toasts);
    live.push(() => {
      dismissToast();
      render(null, toasts);
      toasts.remove();
    });
    render(<ToastRegion />, toasts);
    const view = await mountView(client, fake);
    const order = view.options().map((o) => o.dataset["rowId"]!);
    const first = reviewItemId("missing_payee", ids[0]!);
    const answeredAt = order.indexOf(first);
    // The next row that has nothing waiting, wrapping at the end of the list.
    const expected = order[(answeredAt + 1) % order.length]!;
    (await view.pick("missing_payee", ids[0]!)).querySelector<HTMLButtonElement>("[data-action=dismiss]")!.click();
    await until(() => fake.sent.length === 1, "the answer");
    await until(() => view.options().find((o) => o.getAttribute("aria-selected") === "true")?.dataset["rowId"] === expected, "the next row");
    expect(location.hash).toBe(`#/review?item=${expected}`);
    expect(view.row("missing_payee", ids[0]!).querySelector("[data-waiting-row]") !== null).toBe(true);
    (await until(() => document.querySelector<HTMLElement>("#toast button[data-action=undo]"), "the toast")).click();
    await until(() => fake.calls.join(",") === "withdraw item-1,dismiss item-1", "the withdrawal");
    await until(() => location.hash === `#/review?item=${first}`, "the answered row again");
    await until(() => view.$('#review-detail .review-detail[data-reason="missing_payee"] [data-action=dismiss]'), "its answers again");
  });

  scenario("the last unanswered row the list shows stays picked after its answer, with its waiting line", async () => {
    const fake = fakeInbox();
    const view = await mountView(await fixtureClient13(), fake);
    view.$<HTMLButtonElement>("#review-chip-missing_payee")!.click();
    const detail = await until(() => view.$<HTMLElement>('#review-detail .review-detail[data-reason="missing_payee"]'), "the default detail");
    expect(location.hash.includes("item=")).toBe(false);
    detail.querySelector<HTMLButtonElement>("[data-action=dismiss]")!.click();
    await until(() => fake.sent.length === 1, "the answer");
    await until(() => view.$('#review-detail .review-detail[data-reason="missing_payee"] [data-waiting]'), "the waiting line");
    expect(location.hash).toBe(`#/review?item=missing_payee.${detail.dataset["transactionId"]!}`);
    // Back on every reason, the answered row stays picked rather than the first unanswered one.
    view.$<HTMLButtonElement>("#review-chip-all")!.click();
    await until(() => view.options().length === 4, "every row");
    expect(view.$("#review-detail .review-detail")!.getAttribute("data-reason")).toBe("missing_payee");
  });

  scenario("the sheet below 50rem opens only for a row the owner picks", async () => {
    const view = await mountView(await fixtureClient13(), fakeInbox(), "700px");
    expect(view.$("#review-sheet")).toBe(null);
    expect(view.$("#review-detail")).toBe(null);
    view.options()[1]!.click();
    const sheet = await until(() => view.$<HTMLDialogElement>("#review-sheet"), "the sheet");
    expect(sheet.open).toBe(true);
    expect(sheet.querySelector(".review-detail")!.getAttribute("data-reason")).toBe("missing_payee");
    sheet.querySelector<HTMLButtonElement>(".ld-sheet-head button")!.click();
    await until(() => view.$("#review-sheet") === null, "the sheet to close");
  });

  scenario("a category pick sends the update planAnswer builds, and the row then shows the waiting line", async () => {
    const { client, ids } = await flaggedClient(["uncategorized"]);
    const fake = fakeInbox();
    const view = await mountView(client, fake);
    const id = ids[0]!;
    // Whichever of the two categories the row does not have already: "already like that" sends nothing.
    const own = String((await client.queryObjects("SELECT category_id FROM transactions WHERE id = ?", [id]))[0]!["category_id"]);
    const target = own === dining ? groceries : dining;
    (await view.pick("uncategorized", id)).querySelector<HTMLElement>("[data-review-word=category]")!.click();
    const picker = await until(() => view.$<HTMLElement>("#picker"), "the picker");
    picker.querySelector<HTMLElement>(`[data-option-id="${target}"]`)!.click();
    await until(() => fake.sent.length === 1, "the answer");
    const expected = await planAnswer(queryOf(client as unknown as ReportClient), id, { kind: "category", categoryId: target }, await readChoices(client as unknown as ReportClient), "2026-11-10", []);
    if (!expected.ok) {
      throw new Error(expected.message);
    }
    expect(JSON.stringify(fake.sent[0]!.proposal)).toBe(JSON.stringify(expected.change));
    // The view has moved on (RD11); back on the answered row, it shows what waits.
    await until(() => !location.hash.endsWith(reviewItemId("uncategorized", id)), "the move to the next row");
    await view.pick("uncategorized", id);
    const waiting = await until(() => view.$("[data-waiting=item-1]"), "the waiting line");
    expect(waiting.textContent).toContain("waiting for your iPhone");
    expect(waiting.textContent).toContain(target === dining ? "Dining" : "Groceries");
    expect(view.$("#review-open-count")!.textContent).toBe("4");
    // The list row says it waits, and the progress line counts the answer.
    expect(view.row("uncategorized", id).querySelector(`[data-waiting-row="${id}"]`)!.textContent).toBe("Waiting");
    expect(view.$("#review-progress p")!.textContent).toBe("4 to answer · 1 answer waiting for your iPhone");
    // Withdraw withdraws, dismisses and brings the answer words back.
    view.$<HTMLButtonElement>("[data-action=withdraw]")!.click();
    await until(() => fake.calls.join(",") === "withdraw item-1,dismiss item-1", "the withdrawal");
    await until(() => view.$("#review-detail [data-review-word=category]"), "the word again");
    expect(view.row("uncategorized", id).querySelector("[data-waiting-row]")).toBe(null);
  });

  scenario("a payee created inline is a new payee in the update", async () => {
    const { client, ids } = await flaggedClient(["missing_payee"]);
    const fake = fakeInbox();
    const view = await mountView(client, fake);
    (await view.pick("missing_payee", ids[0]!)).querySelector<HTMLElement>("[data-review-word=payee]")!.click();
    const picker = await until(() => view.$<HTMLElement>("#picker"), "the picker");
    const input = picker.querySelector<HTMLInputElement>("input")!;
    input.value = "Brand New Shop";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    (await until(() => picker.querySelector<HTMLElement>('[data-option-id="__create"]'), "the create row")).click();
    await until(() => fake.sent.length === 1, "the answer");
    const change = fake.sent[0]!.proposal;
    expect(change.type).toBe("update");
    if (change.type === "update") {
      expect(JSON.stringify(change.update.changes.money?.payee_name ?? change.update.changes.money)).toContain("Brand New Shop");
    }
  });

  scenario("a date pick sends an update of the date", async () => {
    const { client, ids } = await flaggedClient(["low_confidence_date"]);
    const fake = fakeInbox();
    const view = await mountView(client, fake);
    const own = String((await client.queryObjects("SELECT transaction_date FROM transactions WHERE id = ?", [ids[0]!]))[0]!["transaction_date"]);
    const target = addDays(own, -4);
    (await view.pick("low_confidence_date", ids[0]!)).querySelector<HTMLElement>("[data-review-word=date]")!.click();
    const picker = await until(() => view.$<HTMLElement>("#picker"), "the picker");
    picker.querySelector<HTMLElement>(`[data-option-id="${target}"]`)!.click();
    await until(() => fake.sent.length === 1, "the answer");
    const change = fake.sent[0]!.proposal;
    expect(change.type === "update" ? JSON.stringify(change.update.changes.date) : "").toBe(JSON.stringify(target));
  });

  scenario("the one-click answers send review answers", async () => {
    const fake = fakeInbox();
    const view = await mountView(await fixtureClient13(), fake);
    const row = view.options().find((option) => option.dataset["rowId"]!.startsWith("possible_duplicate."))!;
    row.click();
    const duplicate = await until(() => view.$<HTMLElement>('#review-detail .review-detail[data-reason="possible_duplicate"]'), "the detail");
    duplicate.querySelector<HTMLButtonElement>("[data-action=dismiss]")!.click();
    await until(() => fake.sent.length === 1, "the answer");
    const change = fake.sent[0]!.proposal;
    const id = duplicate.dataset["transactionId"]!;
    expect(change.type === "review" ? change.review.dismiss.join(",") : "").toBe("possible_duplicate");
    expect(change.type === "review" ? change.review.transaction_id : "").toBe(id);
    await until(() => !location.hash.includes("possible_duplicate."), "the move to the next row");
    const again = await view.pick("possible_duplicate", id);
    await until(() => again.querySelector("[data-waiting]"), "the waiting line");
    expect(again.querySelector("[data-waiting]")!.textContent).toBe("Not a duplicate · waiting for your iPhone");
  });

  scenario("the detail opens the palette in review mode on the reason's word, and Delete opens the delete view", async () => {
    const { client, ids } = await flaggedClient(["uncategorized", "possible_duplicate"]);
    const view = await mountView(client, fakeInbox());
    (await view.pick("uncategorized", ids[0]!)).querySelector<HTMLElement>("[data-open]")!.click();
    const dialog = await until(() => view.$<HTMLDialogElement>("#quick-entry[data-mode=review]"), "the palette");
    await until(() => dialog.querySelector("#qe-word-input"), "the active word");
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector("#qe-review-banner")!.textContent).toContain("Needs review · Uncategorized");
    expect(document.activeElement?.id).toBe("qe-word-input");
    expect(dialog.querySelector("#qe-word-input")!.closest("[data-word]")!.getAttribute("data-word")).toBe("category");
    dialog.querySelector<HTMLButtonElement>("#qe-close")!.click();
    await until(() => view.$("#quick-entry") === null, "the palette to close");
    expect(document.activeElement).toBe(view.row("uncategorized", ids[0]!));

    (await view.pick("possible_duplicate", ids[1]!)).querySelector<HTMLButtonElement>("[data-action=delete]")!.click();
    await until(() => view.$("#quick-entry[data-mode=delete]"), "the delete view");
    view.$<HTMLButtonElement>("#qe-delete-back")!.click();
    await until(() => view.$("#quick-entry") === null, "the palette to close");
  });

  scenario("J and K move between rows across the groups, and the detail follows", async () => {
    const view = await mountView(await fixtureClient13(), fakeInbox());
    const rows = view.options();
    const key = async (from: number, key: string, to: number): Promise<void> => {
      rows[from]!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      await until(() => document.activeElement === rows[to], `row ${String(to)} to take the focus`);
    };
    rows[0]!.focus();
    await key(0, "j", 1);
    await key(1, "ArrowDown", 2);
    await key(2, "k", 1);
    expect(view.$("#review-detail .review-detail")!.getAttribute("data-reason")).toBe("missing_payee");
  });

  it("offers the tab only under minor 3 with the update and review kinds", () => {
    expect(reviewAvailable(3, all)).toBe(true);
    expect(reviewAvailable(2, all)).toBe(false);
    expect(reviewAvailable(3, ["transaction.create.v1", "transaction.update.v1"])).toBe(false);
    expect(reviewAvailable(3, ["transaction.create.v1", "transaction.review.v1"])).toBe(false);
  });
});

describe("answers become items", () => {
  async function expenseId(): Promise<string> {
    const client = await fixtureClient13();
    const rows = await client.queryObjects(
      `SELECT t.id FROM transactions t WHERE t.type = 'expense' AND t.category_id = ? AND t.linked_transaction_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.transaction_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM transaction_split_legs l WHERE l.transaction_id = t.id) ORDER BY t.id LIMIT 1`,
      [groceries],
    );

    return String(rows[0]!["id"]);
  }

  it("a category pick is an update of the money group; a dismissal is a review answer", async () => {
    const client = await fixtureClient13();
    const q = queryOf(client);
    const choices = await readChoices(client);
    const id = await expenseId();
    const update = await planAnswer(q, id, { kind: "category", categoryId: dining }, choices, "2026-11-10", []);
    if (!update.ok || update.change.type !== "update") {
      throw new Error(JSON.stringify(update));
    }
    expect(Object.keys(update.change.update.changes).join(",")).toBe("money");
    expect(update.change.update.changes.money?.category_id).toBe(dining);
    const review = await planAnswer(q, id, { kind: "dismiss", reason: "possible_duplicate" }, choices, "2026-11-10", []);
    expect(review.ok && review.change.type === "review" ? review.change.review.dismiss.join(",") : "no").toBe("possible_duplicate");
  });

  it("refuses a second waiting answer, a collision answer and a balance row", async () => {
    const client = await fixtureClient13();
    const q = queryOf(client);
    const choices = await readChoices(client);
    const id = await expenseId();
    const waiting = await planAnswer(q, id, { kind: "dismiss", reason: "missing_payee" }, choices, "2026-11-10", [{ itemId: "x", transactionId: id, kind: "review" }]);
    expect(waiting.ok ? "" : waiting.message).toBe("review.waiting");
    const collision = await planAnswer(q, id, { kind: "dismiss", reason: "possible_reconciled_transfer_collision" }, choices, "2026-11-10", []);
    expect(collision.ok ? "" : collision.message).toBe("review.noAnswer");
    const opening = await planAnswer(q, "82115D8C-DBF4-4ADB-9DD0-4DD21DDFAB80", { kind: "category", categoryId: groceries }, choices, "2026-11-10", []);
    expect(opening.ok ? "" : opening.message).toBe("edit.blocked.type");
  });
});


describe("the selection bar on the review view", () => {
  scenario("ticking rows shows the bar, Shift-click selects a range across groups, X ticks a row and Esc clears", async () => {
    const view = await mountView(await fixtureClient13(), fakeInbox());
    const boxes = (): HTMLInputElement[] => [...view.host.querySelectorAll<HTMLInputElement>("#review-list input.tx-select")];
    expect(view.$("#selection-bar")).toBe(null);
    boxes()[0]!.click();
    await settle();
    expect(view.$("#selection-count")!.textContent).toBe("1 selected");
    expect(view.$("#selection-all")!.textContent).toBe("Select all 4 matching");
    boxes()[3]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
    await settle();
    expect(view.$("#selection-count")!.textContent).toBe("4 selected");
    expect(view.$("#selection-all")).toBe(null);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(view.$("#selection-bar")).toBe(null);
    const row = view.options()[0]!;
    row.focus();
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }));
    await settle();
    expect(view.$("#selection-count")!.textContent).toBe("1 selected");
    view.$<HTMLElement>('#selection-bar [data-bulk="editCategory"]')!.click();
    await until(() => view.$('#quick-entry[data-mode="bulk"] #qe-bulk-preview'), "the bulk palette");
    expect(view.$("#qe-bulk-count")!.textContent).toBe("1 transaction");
  });
});
