import type { Inbox, InboxResult, Outcome } from "../spec/mirror";
import { describe, expect, it } from "../test/runner";
import { applyOutcomes } from "./outcomes";
import { type OutboxRecord, type OutboxState } from "./outbox";
import { MemoryStore, deviceId } from "./testkit";

const other = "11111111-2222-4333-8444-5555555555ab";
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function record(n: number, state: OutboxState): OutboxRecord {
  return { itemId: id(n), createdAtMs: n, updatedAtMs: n, state, reason: null, item: new Uint8Array(4), local: { enc: new Uint8Array(65), ciphertext: new Uint8Array(20) } };
}

function result(n: number, outcome: Outcome, reason: string | null = null, browser = deviceId): InboxResult {
  return { browser_device_id: browser, decided_at_ms: 1, item_id: id(n), outcome, reason, transaction_id: outcome === "applied" ? "TX" : null };
}

const inbox = (outcomes: InboxResult[]): Inbox => ({ accepts: ["transaction.create.v1"], outcomes });

async function storeWith(...records: OutboxRecord[]): Promise<MemoryStore> {
  const store = new MemoryStore();
  for (const r of records) {
    await store.put(r);
  }

  return store;
}

describe("applying the results of a snapshot", () => {
  it("applied deletes the record", async () => {
    const store = await storeWith(record(1, "sent"), record(2, "processed"));
    const report = await applyOutcomes(store, inbox([result(1, "applied"), result(2, "applied")]), deviceId, 9);
    expect(store.records.size).toBe(0);
    expect(report.deleted.length).toBe(2);
  });

  it("declined and invalid update the record, with the reason", async () => {
    const store = await storeWith(record(1, "sent"), record(2, "queued"));
    await applyOutcomes(store, inbox([result(1, "declined"), result(2, "invalid", "category_unavailable")]), deviceId, 9);
    expect(store.records.get(id(1))).toEqual({ ...record(1, "declined"), updatedAtMs: 9 });
    expect(store.records.get(id(2))).toEqual({ ...record(2, "invalid"), updatedAtMs: 9, reason: "category_unavailable" });
  });

  it("applies a result to a withdrawn record too and flags late application (and tombstones)", async () => {
    const store = await storeWith(record(1, "withdrawn"), record(2, "withdrawn"));
    const tombstones = new Set([id(3)]);
    const report = await applyOutcomes(
      store,
      inbox([result(1, "applied"), result(2, "declined"), result(3, "applied")]),
      deviceId,
      9,
      tombstones,
    );
    expect(store.records.has(id(1))).toBe(false);
    expect(store.records.get(id(2))!.state).toBe("declined");
    expect(report.lateApplied).toEqual([id(1), id(3)]);
  });

  it("ignores a result for an unknown item and for another browser", async () => {
    const store = await storeWith(record(1, "sent"));
    const before = JSON.stringify([...store.records.values()]);
    const report = await applyOutcomes(store, inbox([result(7, "applied"), result(1, "applied", null, other), result(1, "conflicted", null, other)]), deviceId, 9);
    expect(JSON.stringify([...store.records.values()])).toBe(before);
    expect(report.ignored.length).toBe(3);
  });

  it("conflicted sets the state conflicted, with no reason, for a sent, processed or withdrawn record", async () => {
    const store = await storeWith(record(1, "sent"), record(2, "processed"), record(3, "withdrawn"));
    const report = await applyOutcomes(store, inbox([result(1, "conflicted"), result(2, "conflicted"), result(3, "conflicted")]), deviceId, 9);
    for (const n of [1, 2, 3]) {
      expect(store.records.get(id(n))).toEqual({ ...record(n, "conflicted"), updatedAtMs: 9 });
    }
    expect(report.updated.length).toBe(3);
    // A second pass changes nothing: a conflicted record already has its result.
    const again = await applyOutcomes(store, inbox([result(1, "applied")]), deviceId, 20);
    expect(again.ignored.length).toBe(1);
    expect(store.records.get(id(1))!.state).toBe("conflicted");
  });

  it("does not change a record the results do not mention", async () => {
    const store = await storeWith(record(1, "sent"), record(2, "queued"), record(3, "processed"), record(4, "withdrawn"));
    const before = JSON.stringify([...store.records.values()]);
    await applyOutcomes(store, inbox([result(9, "applied")]), deviceId, 9);
    expect(JSON.stringify([...store.records.values()])).toBe(before);
    // An empty list, and a snapshot without an inbox (1.0 and 1.1), change nothing either.
    await applyOutcomes(store, inbox([]), deviceId, 9);
    await applyOutcomes(store, null, deviceId, 9);
    expect(JSON.stringify([...store.records.values()])).toBe(before);
  });

  it("leaves a record that already has a result alone", async () => {
    const store = await storeWith({ ...record(1, "declined"), updatedAtMs: 5 }, record(2, "failed"), record(3, "invalid"));
    const report = await applyOutcomes(store, inbox([result(1, "invalid", "x"), result(2, "applied"), result(3, "applied")]), deviceId, 9);
    expect(store.records.get(id(1))!.state).toBe("declined");
    expect(store.records.get(id(1))!.updatedAtMs).toBe(5);
    expect(store.records.has(id(2)) && store.records.has(id(3))).toBe(true);
    expect(report.ignored.length).toBe(3);
  });

  it("is idempotent: the same snapshot twice gives the same records", async () => {
    const store = await storeWith(record(1, "sent"), record(2, "sent"));
    const snapshot = inbox([result(1, "applied"), result(2, "declined")]);
    await applyOutcomes(store, snapshot, deviceId, 9);
    const once = JSON.stringify([...store.records.values()]);
    await applyOutcomes(store, snapshot, deviceId, 20);
    expect(JSON.stringify([...store.records.values()])).toBe(once);
  });
});
