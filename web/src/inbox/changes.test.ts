import type { Bytes } from "../crypto/bytes";
import { parseItemHeader, splitItem } from "../spec/inbox";
import { ApiError } from "../net/api";
import type { ChangeProposal } from "../spec/changes";
import type { Inbox, InboxResult, Outcome } from "../spec/mirror";
import { describe, expect, it } from "../test/runner";
import { type MirrorRow, NotChangeableError, buildDelete, buildReview, buildUpdate } from "./changes";
import { applyOutcomes } from "./outcomes";
import { ChangeWaitingError } from "./pending";
import { type InboxApi, OutboxSync } from "./sync";
import { MemoryStore, deviceId, expense, installationId, unlockedKeys } from "./testkit";

const TX1 = "1F2C31A4-7809-48DC-A7EA-E1DE5A101650";
const TX2 = "8C1F0000-0000-4000-8000-000000000002";

function row(id: string, overrides: Partial<MirrorRow["transaction"]> = {}, tagIds: string[] = ["T1"]): MirrorRow {
  return {
    transaction: {
      id, type: "expense", transaction_date: "2026-11-09", amount_minor: 1250, currency: "EUR", account_id: "A1", to_account_id: null,
      to_amount_minor: null, to_currency: null, category_id: "C1", payee_id: "P1", note: null, semantic_revision: 3, ...overrides,
    },
    legs: [],
    tagIds,
  };
}

const noteChange = (r: MirrorRow, note: string | null): ChangeProposal => buildUpdate(r, { note: { note } });

describe("building a change from a mirror row", () => {
  it("takes base from the row for exactly the groups of changes, and the revision from the row", () => {
    const r = row(TX1, { note: "Lunch" });
    const c = buildUpdate(r, { note: { note: "Lunch with Ana" }, tags: ["T1", "T2"] });
    if (c.type !== "update") {
      throw new Error("want an update");
    }
    expect(c.update.base_semantic_revision).toBe(3);
    expect(c.update.base).toEqual({ note: { note: "Lunch" }, tags: ["T1"] });
    expect(c.update.transaction_id).toBe(TX1);
  });

  it("builds the money base with null payee_name, the legs in order and the destination columns", () => {
    const r = row(TX1, { category_id: null });
    const split: MirrorRow = { ...r, legs: [{ amount_minor: 600, category_id: "C1", note: null }, { amount_minor: 650, category_id: "C2", note: "x" }] };
    const c = buildUpdate(split, { money: { type: "expense", amount_minor: 1250, category_id: "C3", split_legs: [], payee_id: "P1", payee_name: null, to_account_id: null, to_amount_minor: null, to_currency: null } });
    if (c.type !== "update") {
      throw new Error("want an update");
    }
    expect(c.update.base.money!.split_legs.length).toBe(2);
    expect(c.update.base.money!.payee_name).toBe(null);
    expect(c.update.base.money!.payee_id).toBe("P1");
  });

  it("builds a deletion and a review answer, and refuses a balance adjustment", () => {
    expect(buildDelete(row(TX1))).toEqual({ type: "delete", delete: { transaction_id: TX1, base_semantic_revision: 3 } });
    expect(buildReview(TX1, ["possible_duplicate"])).toEqual({ type: "review", review: { transaction_id: TX1, dismiss: ["possible_duplicate"] } });
    let refused = false;
    try {
      buildDelete(row(TX1, { type: "balance_adjustment" }));
    } catch (error) {
      refused = error instanceof NotChangeableError;
    }
    expect(refused).toBe(true);
  });
});

class FakeServer {
  readonly items = new Map<string, Bytes>();
  readonly api: InboxApi = {
    post: async (item) => {
      this.items.set(parseItemHeader(splitItem(item).header).itemId, item);
    },
    mine: async () => new Set(this.items.keys()),
    withdraw: async (itemId) => {
      if (!this.items.delete(itemId)) {
        throw new ApiError(404, "not_found");
      }
    },
  };
}

async function rig() {
  const keys = await unlockedKeys();
  const phone = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const phoneInboxPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", phone.publicKey));
  const server = new FakeServer();
  const store = new MemoryStore();
  const clock = { now: 1_790_000_000_000 };
  const make = () => new OutboxSync({ api: server.api, store, keys: () => keys, device: { installationId, deviceId, phoneInboxPublicKey }, now: () => clock.now });

  return { server, store, make, sync: make(), clock };
}

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
  } catch (error) {
    return error instanceof ChangeWaitingError ? error.code : "other";
  }

  return undefined;
};

describe("the waiting changes: proposing and the index (E11)", () => {
  it("sends an update, a deletion and a review answer; the copies open as the same change", async () => {
    const { sync, store } = await rig();
    const update = noteChange(row(TX1), "Lunch with Ana");
    const sent = [update, buildDelete(row(TX2)), buildReview(TX1, ["possible_duplicate"])];
    for (const change of sent) {
      const { entry } = await sync.propose(change);
      expect(entry.state).toBe("sent");
      expect(entry.proposal).toBe(null);
      expect(entry.change).toEqual(change);
    }
    expect(store.records.size).toBe(3);
    const listed = (await sync.list()).entries.map((e) => e.change?.type).sort();
    expect(listed).toEqual(["delete", "review", "update"]);
  });

  it("refuses a second update for the same transaction, but allows a deletion beside it, and an update elsewhere", async () => {
    const { sync } = await rig();
    await sync.propose(noteChange(row(TX1), "A"));
    expect(await codeOf(() => sync.propose(noteChange(row(TX1), "B")))).toBe("change_waiting");
    expect(await codeOf(() => sync.propose(buildDelete(row(TX1))))).toBe(undefined);
    expect(await codeOf(() => sync.propose(noteChange(row(TX2), "C")))).toBe(undefined);
    // One review per transaction too.
    await sync.propose(buildReview(TX1, ["missing_payee"]));
    expect(await codeOf(() => sync.propose(buildReview(TX1, ["possible_duplicate"])))).toBe("change_waiting");
    // A create is never refused.
    expect(await codeOf(() => sync.propose(expense()))).toBe(undefined);
    expect((await sync.pending()).map((p) => `${p.kind}:${p.transactionId}`).sort()).toEqual([`delete:${TX1}`, `review:${TX1}`, `update:${TX1}`, `update:${TX2}`].sort());
  });

  it("editing the waiting change withdraws it and the corrected one replaces it", async () => {
    const { sync, store } = await rig();
    const { entry } = await sync.propose(noteChange(row(TX1), "A"));
    const edited = await sync.edit(entry.itemId);
    expect(edited.state).toBe("withdrawn");
    expect(edited.change!.type).toBe("update");
    expect(await sync.pending()).toEqual([]);
    const corrected = await sync.propose(noteChange(row(TX1), "B"), entry.itemId);
    expect(corrected.entry.state).toBe("sent");
    expect(store.records.has(entry.itemId)).toBe(false);
    expect((await sync.pending()).map((p) => p.itemId)).toEqual([corrected.entry.itemId]);
  });

  it("proposing with replaces of the still-waiting change is allowed", async () => {
    const { sync } = await rig();
    const { entry } = await sync.propose(noteChange(row(TX1), "A"));
    expect(await codeOf(() => sync.propose(noteChange(row(TX1), "B"), entry.itemId))).toBe(undefined);
  });

  it("drops a change from the index when it is withdrawn, dismissed, answered or processed", async () => {
    const { sync, server, store, clock } = await rig();
    const a = (await sync.propose(noteChange(row(TX1), "A"))).entry.itemId;
    const b = (await sync.propose(buildDelete(row(TX1)))).entry.itemId;
    const c = (await sync.propose(buildReview(TX1, ["missing_payee"]))).entry.itemId;
    expect((await sync.pending()).length).toBe(3);
    await sync.withdraw(a);
    expect((await sync.pending()).map((p) => p.itemId).sort()).toEqual([b, c].sort());
    // The phone takes b: the server no longer lists it, the entry becomes processed.
    server.items.delete(b);
    await sync.reconcile("ingest");
    expect((await sync.pending()).map((p) => p.itemId)).toEqual([c]);
    // The phone answers c as applied: the record is deleted with the next results.
    clock.now += 1000;
    server.items.delete(c);
    await sync.reconcile("ingest");
    await sync.outcomes({ accepts: [], outcomes: [outcome(c, "applied", null)] });
    expect((await sync.pending()).length).toBe(0);
    expect(store.records.has(c)).toBe(false);
  });

  it("builds the index again after a reload, a relock and an unlock (a new OutboxSync over the same records)", async () => {
    const { sync, make } = await rig();
    await sync.propose(noteChange(row(TX1), "A"));
    await sync.propose(buildDelete(row(TX2)));
    const before = JSON.stringify(await sync.pending());
    expect(JSON.parse(before).length).toBe(2);
    const reloaded = make();
    expect(JSON.stringify(await reloaded.pending())).toBe(before);
    // The reloaded sync also refuses the duplicate.
    expect(await codeOf(() => reloaded.propose(noteChange(row(TX1), "again")))).toBe("change_waiting");
  });
});

function outcome(itemId: string, kind: Outcome, reason: string | null): InboxResult {
  return { browser_device_id: deviceId, decided_at_ms: 1, item_id: itemId, outcome: kind, reason, transaction_id: kind === "applied" ? TX1 : null };
}

describe("results for each kind", () => {
  it("applied deletes, declined and invalid update, conflicted sets conflicted, for updates, deletions and review answers", async () => {
    const { sync, store, clock } = await rig();
    const ids: string[] = [];
    for (const change of [noteChange(row(TX1), "A"), buildDelete(row(TX2)), buildReview(TX1, ["missing_payee"]), noteChange(row(TX2), "B"), buildDelete(row(TX1))]) {
      ids.push((await sync.propose(change)).entry.itemId);
    }
    clock.now += 5000;
    const inbox: Inbox = {
      accepts: ["transaction.update.v1", "transaction.delete.v1", "transaction.review.v1"],
      outcomes: [
        outcome(ids[0]!, "applied", null),
        outcome(ids[1]!, "applied", null),
        outcome(ids[2]!, "declined", null),
        outcome(ids[3]!, "conflicted", null),
        outcome(ids[4]!, "invalid", "transaction_unavailable"),
      ],
    };
    await sync.outcomes(inbox);
    expect(store.records.has(ids[0]!)).toBe(false);
    expect(store.records.has(ids[1]!)).toBe(false);
    expect(store.records.get(ids[2]!)!.state).toBe("declined");
    expect(store.records.get(ids[3]!)!.state).toBe("conflicted");
    expect(store.records.get(ids[3]!)!.reason).toBe(null);
    expect(store.records.get(ids[4]!)!.state).toBe("invalid");
    expect(store.records.get(ids[4]!)!.reason).toBe("transaction_unavailable");
    // The conflicted entry shows its change and offers Edit again through edit().
    const edited = await sync.edit(ids[3]!);
    expect(edited.state).toBe("conflicted");
    expect(edited.change!.type).toBe("update");
    // The index lists none of them: they are no longer waiting.
    expect(await sync.pending()).toEqual([]);
    await sync.dismiss(ids[3]!);
    expect(store.records.has(ids[3]!)).toBe(false);
  });

  it("applyOutcomes ignores a result for a record of another browser or a stale one, as before", async () => {
    const store = new MemoryStore();
    const report = await applyOutcomes(store, { accepts: [], outcomes: [outcome("00000000-0000-4000-8000-000000000099", "conflicted", null)] }, deviceId, 1);
    expect(report.ignored.length).toBe(1);
  });
});
