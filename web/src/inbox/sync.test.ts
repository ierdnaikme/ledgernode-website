import { type Bytes, bytesToHex } from "../crypto/bytes";
import { eraseAll, readWithdrawnTombstones, recordWithdrawnTombstone } from "../keystore/idb";
import { ApiError, NetworkError } from "../net/api";
import { decodeChange } from "../spec/changes";
import { openItem, parseItemHeader, splitItem } from "../spec/inbox";
import { decodeUtf8 } from "../spec/json";
import type { Outcome } from "../spec/mirror";
import { decodeWithdraw, maxWithdrawn, withdrawAccepted } from "../spec/withdraw";
import { describe, expect, it } from "../test/runner";
import { type OutboxRecord, processedPatienceMs } from "./outbox";
import { type InboxApi, OutboxSync } from "./sync";
import { MemoryStore, deviceId, expense, installationId, unlockedKeys } from "./testkit";

/** A fake server: it holds posted items and answers as scripted. */
class FakeServer {
  readonly items = new Map<string, Bytes>();
  readonly order: string[] = [];
  readonly posted: Bytes[] = [];
  /** Answers to the next posts, in order; undefined means success. */
  postScript: (Error | undefined)[] = [];
  mineError: Error | undefined;
  withdrawError: Error | undefined;
  /** Awaited before a post answers, so a test can hold a post open. */
  postGate: Promise<void> | undefined;

  readonly api: InboxApi = {
    post: async (item) => {
      this.order.push("post:start");
      await this.postGate;
      this.posted.push(item);
      const failure = this.postScript.shift();
      if (failure !== undefined) {
        this.order.push("post:fail");
        throw failure;
      }
      this.items.set(parseItemHeader(splitItem(item).header).itemId, item);
      this.order.push("post:ok");
    },
    mine: async () => {
      this.order.push("mine");
      if (this.mineError !== undefined) {
        throw this.mineError;
      }

      return new Set(this.items.keys());
    },
    withdraw: async (itemId) => {
      this.order.push("withdraw");
      if (this.withdrawError !== undefined) {
        throw this.withdrawError;
      }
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
  const sync = new OutboxSync({ api: server.api, store, keys: () => keys, device: { installationId, deviceId, phoneInboxPublicKey }, now: () => clock.now });

  /** The withdrawn items a posted item names, as the phone reads them; undefined for a plain proposal. */
  const listOf = async (item: Bytes): Promise<string[] | undefined> => {
    const browser = { deviceId, signingPublicKey: keys.signingPublicKey };
    const opened = await openItem(item, { installationId, phoneInboxPublicKey }, () => browser, phone.privateKey);
    if (!opened.ok) {
      throw opened.error;
    }
    if (!decodeUtf8(opened.proposal).startsWith('{"kind":"inbox.withdraw"')) {
      decodeChange(opened.proposal);

      return undefined;
    }

    return decodeWithdraw(opened.proposal).withdrawn;
  };

  return { keys, server, store, sync, clock, listOf };
}

const only = (store: MemoryStore): OutboxRecord => {
  const all = [...store.records.values()];
  if (all.length !== 1) {
    throw new Error(`want one record, have ${all.length}`);
  }

  return all[0]!;
};

describe("posting an entry: the answer table", () => {
  it("200: sent", async () => {
    const { sync, store, server } = await rig();
    const { entry, status } = await sync.propose(expense());
    expect(entry.state).toBe("sent");
    expect(entry.proposal?.transaction.payee_name).toBe("Corner Café");
    expect(only(store).state).toBe("sent");
    expect(server.items.size).toBe(1);
    expect(status).toEqual({ full: false, retry: false });
    await eraseAll();
  });

  it("a network error, 429 and 5xx: stays queued, asks for a retry, and the retry sends identical bytes", async () => {
    for (const failure of [new NetworkError("offline"), new ApiError(429, "rate_limited"), new ApiError(500, "internal")]) {
      const { sync, store, server } = await rig();
      server.postScript = [failure];
      const { entry, status } = await sync.propose(expense());
      expect(entry.state).toBe("queued");
      expect(status).toEqual({ full: false, retry: true });
      const first = only(store).item;
      expect(server.items.size).toBe(0);

      const after = await sync.reconcile("retry");
      expect(only(store).state).toBe("sent");
      expect(after).toEqual({ full: false, retry: false });
      expect(bytesToHex(server.posted[1]!)).toBe(bytesToHex(first)); // the same bytes
      expect(bytesToHex(server.posted[0]!)).toBe(bytesToHex(first));
    }
    await eraseAll();
  });

  it("409 inbox_full: stays queued and waits for the next ingest, not for the retry timer", async () => {
    const { sync, store, server } = await rig();
    server.postScript = [new ApiError(409, "inbox_full")];
    const { entry, status } = await sync.propose(expense());
    expect(entry.state).toBe("queued");
    expect(status).toEqual({ full: true, retry: false }); // the UI can tell: full, and no retry timer
    const posts = server.posted.length;

    // The back-off retry leaves it alone.
    expect(await sync.reconcile("retry")).toEqual({ full: true, retry: false });
    expect(server.posted.length).toBe(posts);
    expect(only(store).state).toBe("queued");

    // The next ingest posts it again, and the flag clears.
    expect(await sync.reconcile("ingest")).toEqual({ full: false, retry: false });
    expect(only(store).state).toBe("sent");
    await eraseAll();
  });

  it("409 inbox_full again after an ingest keeps the flag", async () => {
    const { sync, server } = await rig();
    server.postScript = [new ApiError(409, "inbox_full"), new ApiError(409, "inbox_full")];
    await sync.propose(expense());
    expect((await sync.reconcile("ingest")).full).toBe(true);
    expect((await sync.reconcile("ingest")).full).toBe(false);
    await eraseAll();
  });

  it("409 item_conflict, 413, 415 and 422 invalid_item: failed with the code, and never posted again", async () => {
    for (const [status, code] of [[409, "item_conflict"], [413, "payload_too_large"], [415, "unsupported_media_type"], [422, "invalid_item"]] as const) {
      const { sync, store, server } = await rig();
      server.postScript = [new ApiError(status, code)];
      const { entry } = await sync.propose(expense());
      expect(entry.state).toBe("failed");
      expect(entry.reason).toBe(code);
      expect(only(store).reason).toBe(code);
      const posts = server.posted.length;
      await sync.reconcile("ingest");
      await sync.reconcile("retry");
      expect(server.posted.length).toBe(posts);
      await expect(sync.resend(only(store).itemId)).rejects.toThrow();
      expect(only(store).state).toBe("failed");
    }
    await eraseAll();
  });

  it("401 device_revoked and unknown_device: the error reaches the caller so the browser erases", async () => {
    for (const code of ["device_revoked", "unknown_device"]) {
      const { sync, server } = await rig();
      server.postScript = [new ApiError(401, code)];
      let seen = "";
      await sync.propose(expense()).catch((error: unknown) => {
        seen = error instanceof ApiError ? error.code : "other";
      });
      expect(seen).toBe(code);
      server.mineError = new ApiError(401, code);
      seen = "";
      await sync.reconcile("ingest").catch((error: unknown) => {
        seen = error instanceof ApiError ? error.code : "other";
      });
      expect(seen).toBe(code);
    }
    await eraseAll();
  });
});

describe("reconciling with GET /v1/inbox/mine", () => {
  it("a sent entry that is no longer listed becomes processed", async () => {
    const { sync, store, server } = await rig();
    await sync.propose(expense());
    server.items.clear(); // the phone fetched and acknowledged it
    await sync.reconcile("ingest");
    expect(only(store).state).toBe("processed");
    await eraseAll();
  });

  it("a queued entry that is listed becomes sent, without a second post", async () => {
    const { sync, store, server } = await rig();
    server.postScript = [new NetworkError("response lost")];
    await sync.propose(expense());
    // The server did store it; only the answer was lost.
    server.items.set(only(store).itemId, only(store).item);
    const posts = server.posted.length;
    await sync.reconcile("ingest");
    expect(only(store).state).toBe("sent");
    expect(server.posted.length).toBe(posts);
    await eraseAll();
  });

  it("posts the other queued entries again, oldest first, and leaves the rest alone", async () => {
    const { sync, store, server, clock } = await rig();
    server.postScript = [new NetworkError("down"), new NetworkError("down")];
    await sync.propose(expense("First"));
    clock.now += 1000;
    await sync.propose(expense("Second"));
    clock.now += 1000;
    await sync.propose(expense("Third")); // sent
    await sync.reconcile("ingest");
    const states = (await store.list()).map((r) => r.state);
    expect(states).toEqual(["sent", "sent", "sent"]);
    const ids = [...server.items.keys()];
    expect(ids.length).toBe(3);
    // A sent entry that is still listed stays sent.
    await sync.reconcile("ingest");
    expect((await store.list()).map((r) => r.state)).toEqual(["sent", "sent", "sent"]);
    await eraseAll();
  });

  it("when mine fails it changes nothing and asks for a retry", async () => {
    const { sync, store, server } = await rig();
    await sync.propose(expense());
    server.mineError = new NetworkError("offline");
    expect(await sync.reconcile("ingest")).toEqual({ full: false, retry: true });
    expect(only(store).state).toBe("sent");
    server.mineError = new ApiError(500, "internal");
    expect((await sync.reconcile("ingest")).retry).toBe(true);
    await eraseAll();
  });

  it("does not touch withdrawn, declined, invalid, failed or processed entries", async () => {
    const { sync, store } = await rig();
    for (const [i, state] of (["withdrawn", "declined", "invalid", "failed", "processed"] as const).entries()) {
      await store.put({ itemId: `00000000-0000-4000-8000-00000000000${i + 1}`, createdAtMs: i, updatedAtMs: i, state, reason: null, item: new Uint8Array(4), local: { enc: new Uint8Array(65), ciphertext: new Uint8Array(20) } });
    }
    await sync.reconcile("ingest");
    expect((await store.list()).map((r) => r.state)).toEqual(["withdrawn", "declined", "invalid", "failed", "processed"]);
    await eraseAll();
  });

  it("asks the server nothing when no entry is queued or sent", async () => {
    const { sync, store, server } = await rig();
    expect(await sync.reconcile("ingest")).toEqual({ full: false, retry: false });
    await store.put({ itemId: "00000000-0000-4000-8000-000000000009", createdAtMs: 1, updatedAtMs: 1, state: "declined", reason: null, item: new Uint8Array(4), local: { enc: new Uint8Array(65), ciphertext: new Uint8Array(20) } });
    await sync.reconcile("ingest");
    expect(server.order).toEqual([]);
    await sync.propose(expense());
    await sync.reconcile("ingest");
    expect(server.order).toEqual(["post:start", "post:ok", "mine"]);
    await eraseAll();
  });
});

describe("withdrawing, editing, resending and dismissing", () => {
  it("withdraws a sent entry: 204 makes it withdrawn and the server forgets it", async () => {
    const { sync, store, server } = await rig();
    await sync.propose(expense());
    const entry = await sync.withdraw(only(store).itemId);
    expect(entry.state).toBe("withdrawn");
    expect(server.items.size).toBe(0);
    await eraseAll();
  });

  it("a 404 on a sent entry means the phone already took it: processed", async () => {
    const { sync, store, server } = await rig();
    await sync.propose(expense());
    server.items.clear();
    const entry = await sync.withdraw(only(store).itemId);
    expect(entry.state).toBe("processed");
    expect(only(store).state).toBe("processed");
    await eraseAll();
  });

  it("a 404 on a queued entry (never stored) and an offline withdraw of a queued entry both withdraw it", async () => {
    const { sync, store, server } = await rig();
    server.postScript = [new NetworkError("down")];
    await sync.propose(expense());
    expect((await sync.withdraw(only(store).itemId)).state).toBe("withdrawn");

    const second = await rig();
    second.server.postScript = [new NetworkError("down")];
    await second.sync.propose(expense());
    second.server.withdrawError = new NetworkError("down");
    expect((await second.sync.withdraw(only(second.store).itemId)).state).toBe("withdrawn");
    await eraseAll();
  });

  it("an offline withdraw of a sent entry rejects and changes nothing", async () => {
    const { sync, store, server } = await rig();
    await sync.propose(expense());
    server.withdrawError = new NetworkError("down");
    await expect(sync.withdraw(only(store).itemId)).rejects.toThrow();
    expect(only(store).state).toBe("sent");
    await eraseAll();
  });

  it("edit withdraws a sent entry and returns the decrypted proposal; the corrected entry replaces it", async () => {
    const { sync, store, server } = await rig();
    await sync.propose(expense("Typo Shop", "wrong amount"));
    const old = only(store).itemId;
    const edited = await sync.edit(old);
    expect(edited.state).toBe("withdrawn");
    expect(edited.proposal?.transaction.payee_name).toBe("Typo Shop");
    expect(edited.proposal?.transaction.note).toBe("wrong amount");
    expect(server.items.size).toBe(0);

    const fixed = expense("Typo Shop", "right amount");
    const { entry } = await sync.propose(fixed, old);
    expect(entry.state).toBe("sent");
    const all = await store.list();
    expect(all.length).toBe(1); // the old record is gone, the new one is a new item
    expect(all[0]!.itemId === old).toBe(false);
    await eraseAll();
  });

  it("edit of a declined, invalid or failed entry needs no withdrawal; of a processed entry it gives no proposal", async () => {
    const { sync, store, server } = await rig();
    await sync.propose(expense("Declined Shop"));
    const id = only(store).itemId;
    await store.put({ ...only(store), state: "declined", reason: null });
    const posts = server.order.length;
    const edited = await sync.edit(id);
    expect(edited.state).toBe("declined");
    expect(edited.proposal?.transaction.payee_name).toBe("Declined Shop");
    expect(server.order.length).toBe(posts); // no DELETE

    await store.put({ ...only(store), state: "processed" });
    expect(await sync.edit(id)).toEqual({ state: "processed", proposal: null, change: null });
    await eraseAll();
  });

  it("edit that arrives too late (the phone took it) says so", async () => {
    const { sync, store, server } = await rig();
    await sync.propose(expense());
    server.items.clear();
    expect(await sync.edit(only(store).itemId)).toEqual({ state: "processed", proposal: null, change: null });
    await eraseAll();
  });

  it("resends a processed entry after 24 hours with the same bytes, and dismisses", async () => {
    const { sync, store, server, clock } = await rig();
    await sync.propose(expense());
    const record = only(store);
    server.items.clear();
    await sync.reconcile("ingest");
    expect(only(store).state).toBe("processed");

    await expect(sync.resend(record.itemId)).rejects.toThrow(); // too early
    await expect(sync.dismiss(record.itemId)).rejects.toThrow();
    clock.now += processedPatienceMs;
    const { entry } = await sync.resend(record.itemId);
    expect(entry.state).toBe("sent");
    expect(bytesToHex(server.posted[server.posted.length - 1]!)).toBe(bytesToHex(record.item));

    await store.put({ ...only(store), state: "withdrawn" });
    await sync.dismiss(record.itemId);
    expect(store.records.size).toBe(0);
    await eraseAll();
  });
});

describe("the list", () => {
  it("shows every entry oldest first, each with its proposal opened in the worker", async () => {
    const { sync, clock } = await rig();
    await sync.propose(expense("One"));
    clock.now += 10;
    await sync.propose(expense("Two", "note two"));
    const { entries, status } = await sync.list();
    expect(entries.map((e) => e.proposal?.transaction.payee_name)).toEqual(["One", "Two"]);
    expect(entries[1]!.proposal?.transaction.note).toBe("note two");
    expect(status.full).toBe(false);
    // No bytes cross to the UI.
    expect(Object.keys(entries[0]!).sort().join()).toBe("change,createdAtMs,file,itemId,proposal,reason,state,updatedAtMs");
    await eraseAll();
  });

  it("lists an entry whose copy no longer opens without its contents", async () => {
    const { sync, store } = await rig();
    await sync.propose(expense());
    const record = only(store);
    await store.put({ ...record, local: { ...record.local, ciphertext: record.local.ciphertext.map((b, i) => (i === 3 ? b ^ 1 : b)) } });
    const { entries } = await sync.list();
    expect(entries.length).toBe(1);
    expect(entries[0]!.proposal).toBe(null);
    await eraseAll();
  });
});

describe("concurrency", () => {
  it("a reconcile started during a post waits for it, so the records never interleave", async () => {
    const { sync, store, server } = await rig();
    let open!: () => void;
    server.postGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const posting = sync.propose(expense("Slow"));
    const reconciling = sync.reconcile("ingest");
    const withdrawing = sync.list();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Nothing but the post has reached the server while it is held open.
    expect(server.order.join()).toBe("post:start");
    open();
    const [posted, status] = await Promise.all([posting, reconciling, withdrawing]);
    expect(posted.entry.state).toBe("sent");
    expect(status.full).toBe(false);
    expect(server.order.join()).toBe("post:start,post:ok,mine");
    expect(only(store).state).toBe("sent");
    expect(server.items.size).toBe(1);
  });

  it("two reconciles at once post a queued entry once", async () => {
    const { sync, server } = await rig();
    server.postScript = [new NetworkError("down")];
    await sync.propose(expense());
    const before = server.posted.length;
    await Promise.all([sync.reconcile("ingest"), sync.reconcile("ingest"), sync.reconcile("retry")]);
    expect(server.posted.length - before).toBe(1);
    expect(server.items.size).toBe(1);
    await eraseAll();
  });

  it("a failed operation does not stop the chain", async () => {
    const { sync, store } = await rig();
    await expect(sync.withdraw("00000000-0000-4000-8000-0000000000ff")).rejects.toThrow();
    await sync.propose(expense());
    expect(store.records.size).toBe(1);
    await eraseAll();
  });
});

describe("a dropped file's entry (Part B)", () => {
  async function dropped(itemId: string) {
    const { sealFile } = await import("../files/body");
    const sealed = await sealFile(new TextEncoder().encode("%PDF-1.7\n"), itemId, installationId);

    return {
      itemId,
      file: { body_sha256: sealed.bodySha256, key: sealed.key, media_type: "application/pdf" as const, name: "statement.pdf", nonce: sealed.nonce, size: sealed.size },
    };
  }

  it("is stored and posted under the body's item ID, and lists its name, type and size, never its key", async () => {
    const { sync, store, server } = await rig();
    const itemId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const { entry } = await sync.proposeFile(await dropped(itemId));
    expect(entry.itemId).toBe(itemId);
    expect(entry.state).toBe("sent");
    expect(entry.file).toEqual({ name: "statement.pdf", media_type: "application/pdf", size: 9 });
    expect(entry.proposal).toBe(null);
    expect(entry.change).toBe(null);
    expect(JSON.stringify(entry).includes("key")).toBe(false);
    expect(only(store).itemId).toBe(itemId);
    expect(server.items.has(itemId)).toBe(true);
    const listed = await sync.list();
    expect(listed.entries[0]?.file?.name).toBe("statement.pdf");
    expect(listed.pending.length).toBe(0);
    await eraseAll();
  });

  it("is remembered in memory when the phone imports it, until it is dismissed; an applied entry is not", async () => {
    const { sync, store } = await rig();
    const pdf = "0f8fad5b-d9cb-469f-a165-708677289510";
    const declinedFile = "0f8fad5b-d9cb-469f-a165-708677289511";
    await sync.proposeFile(await dropped(pdf));
    await sync.proposeFile(await dropped(declinedFile));
    const { entry: create } = await sync.propose(expense());
    const result = (itemId: string, outcome: "applied" | "declined") => ({
      browser_device_id: deviceId, decided_at_ms: 1, item_id: itemId, outcome, reason: null, transaction_id: null,
    });
    const inbox = { accepts: ["file.import.v1", "transaction.create.v1"], outcomes: [result(pdf, "applied"), result(declinedFile, "declined"), result(create.itemId, "applied")] };
    await sync.outcomes(inbox);
    let listed = await sync.list();
    expect(listed.imported.map((f) => f.itemId).join()).toBe(pdf);
    expect(listed.imported[0]?.file).toEqual({ name: "statement.pdf", media_type: "application/pdf", size: 9 });
    expect(JSON.stringify(listed.imported).includes("key")).toBe(false);
    // The record itself is gone as for any applied entry; the declined file stays as a record.
    expect(store.records.has(pdf)).toBe(false);
    expect(listed.entries.map((e) => `${e.itemId}:${e.state}`).join()).toBe(`${declinedFile}:declined`);
    // The same results again (every ingest carries them) add nothing.
    await sync.outcomes(inbox);
    listed = await sync.list();
    expect(listed.imported.length).toBe(1);
    sync.dismissImported(pdf);
    expect((await sync.list()).imported.length).toBe(0);
    await eraseAll();
  });

  it("is withdrawn like any entry, and is never sent again or edited (E21)", async () => {
    const { sync, server, clock } = await rig();
    const itemId = "0f8fad5b-d9cb-469f-a165-70867728950f";
    await sync.proposeFile(await dropped(itemId));
    server.items.clear(); // the phone took it: processed on the next reconcile
    await sync.reconcile("ingest");
    clock.now += processedPatienceMs + 1;
    let refused = false;
    try {
      await sync.resend(itemId);
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    const edited = await sync.edit(itemId);
    expect(edited.proposal).toBe(null);
    expect(edited.change).toBe(null);
    await eraseAll();
  });
});

describe("Undo and withdrawn tombstones", () => {
  it("Undo removes the entry from the server, also when a second tab reconciled in between", async () => {
    const { keys, sync, store, server, clock } = await rig();
    const phone = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const phoneInboxPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", phone.publicKey));
    const secondTab = new OutboxSync({ api: server.api, store, keys: () => keys, device: { installationId, deviceId, phoneInboxPublicKey }, now: () => clock.now });
    const { entry } = await sync.propose(expense("Undo me"));
    // The entry is on the server at once: closing the tab during the Undo toast must not hold it back.
    expect(server.items.has(entry.itemId)).toBe(true);
    await secondTab.reconcile("ingest");
    expect((await sync.withdraw(entry.itemId)).state).toBe("withdrawn");
    expect(server.items.size).toBe(0);
    await eraseAll();
  });

  it("reports late application of an entry whose post and withdrawal got no answer", async () => {
    const { sync, server } = await rig();
    server.postScript = [new NetworkError("answer lost")];
    server.withdrawError = new NetworkError("offline");
    const { entry } = await sync.propose(expense("Answer lost"));
    expect(entry.state).toBe("queued");
    expect((await sync.withdraw(entry.itemId)).state).toBe("withdrawn");
    await sync.dismiss(entry.itemId);
    const outcome = { browser_device_id: deviceId, decided_at_ms: 2, item_id: entry.itemId, outcome: "applied" as const, reason: null, transaction_id: "TX-LOST" };
    expect(await sync.outcomes({ accepts: ["transaction.create.v1"], outcomes: [outcome] })).toEqual([entry.itemId]);
    await eraseAll();
  });

  it("records a tombstone for a withdrawn sent entry and reports late application once", async () => {
    const { sync } = await rig();
    const { entry } = await sync.propose(expense("Withdrawn after send"));
    await sync.withdraw(entry.itemId);
    await sync.dismiss(entry.itemId);
    const inbox = {
      accepts: ["transaction.create.v1"],
      outcomes: [
        {
          browser_device_id: deviceId,
          decided_at_ms: 2,
          item_id: entry.itemId,
          outcome: "applied" as const,
          reason: null,
          transaction_id: "TX-LATE",
        },
      ],
    };
    const first = await sync.outcomes(inbox);
    expect(first).toEqual([entry.itemId]);
    // Tombstone is consumed so subsequent snapshots do not re-alert.
    const second = await sync.outcomes(inbox);
    expect(second).toEqual([]);
    await eraseAll();
  });
});

describe("telling the phone what was taken back", () => {
  const accepts = ["transaction.create.v1", withdrawAccepted];
  const result = (itemId: string, outcome: Outcome = "applied") => ({
    browser_device_id: deviceId, decided_at_ms: 2, item_id: itemId, outcome, reason: outcome === "invalid" ? "malformed" : null, transaction_id: null,
  });
  const undo = async (sync: OutboxSync, itemId: string): Promise<void> => {
    await sync.withdraw(itemId);
    await sync.dismiss(itemId);
  };

  it("names an undone entry in the next item, whatever the server did with it", async () => {
    const { sync, server, listOf } = await rig();
    await sync.outcomes({ accepts, outcomes: [] });
    const { entry: undone } = await sync.propose(expense("Undone"));
    expect(await listOf(server.items.get(undone.itemId)!)).toBe(undefined);
    const kept = server.items.get(undone.itemId)!;
    await undo(sync, undone.itemId);
    server.items.set(undone.itemId, kept); // it answered 204 and kept the item

    const { entry: next } = await sync.propose(expense("Next"));
    expect(await listOf(server.items.get(next.itemId)!)).toEqual([undone.itemId]);
    // The browser's own copy is the entry alone.
    expect((await sync.list()).entries.find((e) => e.itemId === next.itemId)?.proposal?.transaction.payee_name).toBe("Next");
    await eraseAll();
  });

  it("names a corrected entry in the one that replaces it", async () => {
    const { sync, server, listOf } = await rig();
    await sync.outcomes({ accepts, outcomes: [] });
    const { entry: wrong } = await sync.propose(expense("Wrong"));
    await sync.edit(wrong.itemId);
    const { entry: right } = await sync.propose(expense("Right"), wrong.itemId);
    expect(await listOf(server.items.get(right.itemId)!)).toEqual([wrong.itemId]);
    await eraseAll();
  });

  it("sends plain proposals to a phone that does not read the list", async () => {
    const { sync, server, listOf } = await rig();
    await sync.outcomes({ accepts: ["transaction.create.v1"], outcomes: [] });
    const { entry: undone } = await sync.propose(expense("Undone"));
    await undo(sync, undone.itemId);
    const { entry: next } = await sync.propose(expense("Next"));
    expect(await listOf(server.items.get(next.itemId)!)).toBe(undefined);
    await eraseAll();
  });

  it("repeats a name until the phone decided an item that carried it", async () => {
    const { sync, server, listOf } = await rig();
    await sync.outcomes({ accepts, outcomes: [] });
    const { entry: undone } = await sync.propose(expense("Undone"));
    await undo(sync, undone.itemId);
    const { entry: first } = await sync.propose(expense("First"));
    const { entry: second } = await sync.propose(expense("Second"));
    expect(await listOf(server.items.get(second.itemId)!)).toEqual([undone.itemId]);

    // An invalid item may not have been read to its list, and the first one's result is not the last carrier's.
    await sync.outcomes({ accepts, outcomes: [result(second.itemId, "invalid")] });
    const { entry: third } = await sync.propose(expense("Third"));
    expect(await listOf(server.items.get(third.itemId)!)).toEqual([undone.itemId]);
    await sync.outcomes({ accepts, outcomes: [result(first.itemId), result(third.itemId, "declined")] });
    const { entry: fourth } = await sync.propose(expense("Fourth"));
    expect(await listOf(server.items.get(fourth.itemId)!)).toBe(undefined);
    // The name stays remembered, so a late result is still reported.
    expect(await sync.outcomes({ accepts, outcomes: [result(undone.itemId)] })).toEqual([undone.itemId]);
    await eraseAll();
  });

  it("does not name an entry that can still be sent again", async () => {
    const { sync, server, clock, listOf } = await rig();
    await sync.outcomes({ accepts, outcomes: [] });
    const { entry: taken } = await sync.propose(expense("Taken"));
    server.items.delete(taken.itemId); // the phone fetched it, so the withdrawal comes too late
    expect((await sync.withdraw(taken.itemId)).state).toBe("processed");
    const { entry: next } = await sync.propose(expense("Next"));
    expect(await listOf(server.items.get(next.itemId)!)).toBe(undefined);
    // Dismissed for good, it can no longer be sent.
    clock.now += processedPatienceMs;
    await sync.dismiss(taken.itemId);
    const { entry: last } = await sync.propose(expense("Last"));
    expect(await listOf(server.items.get(last.itemId)!)).toEqual([taken.itemId]);
    await eraseAll();
  });

  it("spreads a long list over the next items, the newest first", async () => {
    const { sync, server, listOf } = await rig();
    await sync.outcomes({ accepts, outcomes: [] });
    const ids = Array.from({ length: maxWithdrawn + 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    for (const [i, id] of ids.entries()) {
      await recordWithdrawnTombstone(id, i);
    }
    const { entry: first } = await sync.propose(expense("First"));
    const { entry: second } = await sync.propose(expense("Second"));
    const one = (await listOf(server.items.get(first.itemId)!))!;
    const two = (await listOf(server.items.get(second.itemId)!))!;
    expect(one).toEqual([...ids].reverse().slice(0, maxWithdrawn));
    expect(two.slice(0, 20)).toEqual([...ids.slice(0, 20)].reverse());
    expect(two.length).toBe(maxWithdrawn);
    expect((await readWithdrawnTombstones()).length).toBe(ids.length);
    await eraseAll();
  });
});
