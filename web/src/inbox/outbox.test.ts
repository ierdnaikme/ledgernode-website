import { type Bytes, utf8 } from "../crypto/bytes";
import {
  type DeviceRecord,
  type OutboxRecord,
  databaseName,
  databaseVersion,
  deleteOutboxRecord,
  eraseAll,
  listOutbox,
  readDevice,
  readMirror,
  readOutboxRecord,
  writeMirror,
  writeOutboxRecord,
} from "../keystore/idb";
import { enroll, unlock } from "../keystore/keystore";
import { deriveWrappingKey } from "../keystore/wrap";
import type { Proposal } from "../spec/proposal";
import { describe, expect, it } from "../test/runner";
import { queueItem } from "./item";
import {
  type OutboxEvent,
  type OutboxEventType,
  OutboxTransitionError,
  allowedFrom,
  openLocalCopy,
  outboxStates,
  processedPatienceMs,
  sealLocalCopy,
  transition,
} from "./outbox";

const itemId = "00000000-0000-4000-8000-000000000001";

function expenseProposal(payeeName: string, note: string): Proposal {
  return {
    kind: "transaction.create",
    v: 1,
    transaction: {
      account_id: "A1", amount_minor: 1250, category_id: "C1", currency: "EUR", note, payee_id: null, payee_name: payeeName,
      split_legs: [], tag_ids: [], to_account_id: null, to_amount_minor: null, to_currency: null, transaction_date: "2026-11-09", type: "expense",
    },
  };
}
const installationId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function record(state: OutboxRecord["state"], extra: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    itemId, createdAtMs: 1000, updatedAtMs: 2000, state, reason: null, item: new Uint8Array([1, 2, 3]), local: { enc: new Uint8Array(65), ciphertext: new Uint8Array(20) },
    ...extra,
  };
}

const events: OutboxEvent[] = [
  { type: "accepted" },
  { type: "refused", code: "item_conflict" },
  { type: "gone" },
  { type: "withdraw" },
  { type: "resend" },
  { type: "result", outcome: "applied" },
  { type: "result", outcome: "declined" },
  { type: "result", outcome: "invalid", reason: "category_unavailable" },
  { type: "result", outcome: "conflicted" },
  { type: "dismiss" },
];

/** The table of "Browser flow", written out pair by pair: where an event may start from. */
const expectedAllowed: Record<OutboxEventType, string> = {
  accepted: "queued",
  refused: "queued",
  gone: "sent",
  withdraw: "queued,sent",
  resend: "processed",
  result: "queued,sent,processed,withdrawn",
  dismiss: "processed,withdrawn,declined,invalid,failed,conflicted",
};

const later = 2000 + processedPatienceMs;

describe("outbox transitions", () => {
  it("names the table of the plan", () => {
    for (const type of Object.keys(expectedAllowed) as OutboxEventType[]) {
      expect(allowedFrom[type].join(",")).toBe(expectedAllowed[type]);
    }
  });

  it("allows every pair in the table and refuses every other, over all states and events", () => {
    let allowed = 0;
    let refused = 0;
    for (const state of outboxStates) {
      for (const event of events) {
        const shouldAllow = expectedAllowed[event.type].split(",").includes(state);
        let outcome: "allowed" | "refused" = "allowed";
        try {
          transition(record(state), event, later);
        } catch (error) {
          if (!(error instanceof OutboxTransitionError)) {
            throw error;
          }
          outcome = "refused";
        }
        if ((outcome === "allowed") !== shouldAllow) {
          throw new Error(`${event.type} on ${state}: ${outcome}, want ${shouldAllow ? "allowed" : "refused"}`);
        }
        if (shouldAllow) {
          allowed++;
        } else {
          refused++;
        }
      }
    }
    expect(outboxStates.length * events.length).toBe(allowed + refused);
    expect(allowed).toBe(1 + 1 + 1 + 2 + 1 + 4 * 4 + 6);
  });

  it("moves to the states of the plan, and sets updatedAtMs and the reason", () => {
    const at = 5000;
    const update = (t: ReturnType<typeof transition>): OutboxRecord => {
      if (t.kind !== "update") {
        throw new Error("want an update");
      }

      return t.record;
    };
    expect(update(transition(record("queued"), { type: "accepted" }, at))).toEqual(record("sent", { updatedAtMs: at }));
    expect(update(transition(record("queued"), { type: "refused", code: "invalid_item" }, at))).toEqual(record("failed", { updatedAtMs: at, reason: "invalid_item" }));
    expect(update(transition(record("sent"), { type: "gone" }, at)).state).toBe("processed");
    expect(update(transition(record("sent"), { type: "withdraw" }, at)).state).toBe("withdrawn");
    expect(update(transition(record("queued"), { type: "withdraw" }, at)).state).toBe("withdrawn");
    expect(update(transition(record("processed"), { type: "resend" }, later)).state).toBe("queued");
    expect(update(transition(record("sent"), { type: "result", outcome: "declined" }, at))).toEqual(record("declined", { updatedAtMs: at }));
    expect(update(transition(record("withdrawn"), { type: "result", outcome: "invalid", reason: "text_invalid" }, at))).toEqual(
      record("invalid", { updatedAtMs: at, reason: "text_invalid" }),
    );
    expect(update(transition(record("sent"), { type: "result", outcome: "conflicted" }, at))).toEqual(record("conflicted", { updatedAtMs: at }));
    expect(update(transition(record("processed"), { type: "result", outcome: "conflicted" }, at)).reason).toBe(null);
    expect(transition(record("conflicted"), { type: "dismiss" }, at)).toEqual({ kind: "delete" });
    expect(transition(record("withdrawn"), { type: "result", outcome: "applied" }, at)).toEqual({ kind: "delete" });
    expect(transition(record("failed"), { type: "dismiss" }, at)).toEqual({ kind: "delete" });
  });

  it("does not mutate the record it is given", () => {
    const original = record("queued");
    const copy = JSON.stringify(original);
    transition(original, { type: "accepted" }, 9);
    expect(JSON.stringify(original)).toBe(copy);
  });

  it("makes a processed entry wait 24 hours for send again and dismiss, and no longer for a result", () => {
    const entry = record("processed");
    for (const event of [{ type: "resend" }, { type: "dismiss" }] as OutboxEvent[]) {
      expect(() => transition(entry, event, 2000 + processedPatienceMs - 1)).toThrow();
      transition(entry, event, 2000 + processedPatienceMs);
    }
    transition(entry, { type: "result", outcome: "applied" }, 2001);
  });

  it("never retries a failed entry", () => {
    for (const event of events.filter((e) => e.type !== "dismiss")) {
      expect(() => transition(record("failed"), event, later)).toThrow();
    }
  });

  it("leaves a conflicted entry only by dismissing it: no event but dismiss applies", () => {
    for (const event of events.filter((e) => e.type !== "dismiss")) {
      expect(() => transition(record("conflicted"), event, later)).toThrow();
    }
    expect(outboxStates.includes("conflicted")).toBe(true);
  });
});

// ---- Storage ----

async function wrappingKey(prf: Bytes): Promise<CryptoKey> {
  return deriveWrappingKey(new Uint8Array(prf), "unlock");
}

async function enrolled(prf: Bytes) {
  await eraseAll();
  const keys = await enroll({
    wrappingKey: await deriveWrappingKey(new Uint8Array(prf), "enroll"),
    credentialId: crypto.getRandomValues(new Uint8Array(16)),
    prfSalt: crypto.getRandomValues(new Uint8Array(32)),
    label: "Chrome on Mac",
  });

  return keys;
}

describe("the local copy", () => {
  it("opens with the recipient key, and only for its own item and installation", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const keys = await enrolled(prf);
    const proposal = utf8('{"kind":"transaction.create"}');
    const local = await sealLocalCopy(keys.recipientPublicKey, itemId, installationId, proposal);
    expect(local.enc.length).toBe(65);
    expect(local.ciphertext.length).toBe(proposal.length + 16);
    const stored = { itemId, local };
    expect(Array.from(await openLocalCopy(keys.recipientKey, keys.recipientPublicKey, stored, installationId)).join()).toBe(Array.from(proposal).join());
    await expect(openLocalCopy(keys.recipientKey, keys.recipientPublicKey, { itemId: itemId.replace(/1$/, "2"), local }, installationId)).rejects.toThrow("does not open");
    await expect(openLocalCopy(keys.recipientKey, keys.recipientPublicKey, stored, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef")).rejects.toThrow("does not open");
    const flipped = { itemId, local: { ...local, ciphertext: local.ciphertext.map((b, i) => (i === 0 ? b ^ 1 : b)) } };
    await expect(openLocalCopy(keys.recipientKey, keys.recipientPublicKey, flipped, installationId)).rejects.toThrow("does not open");
    await eraseAll();
  });
});

describe("outbox storage", () => {
  it("keeps records across a relock and opens the copy again after unlock", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const first = await enrolled(prf);
    const proposal = utf8('{"note":"first run"}');
    const local = await sealLocalCopy(first.recipientPublicKey, itemId, installationId, proposal);
    await writeOutboxRecord(record("sent", { local }));
    await writeOutboxRecord(record("queued", { itemId: "00000000-0000-4000-8000-000000000002", createdAtMs: 500 }));

    // A relock drops the worker's keys; a reload opens the database afresh. Unlock unwraps them again.
    const second = await unlock(await wrappingKey(prf));
    const listed = await listOutbox();
    expect(listed.map((r) => r.itemId)).toEqual(["00000000-0000-4000-8000-000000000002", itemId]); // oldest first
    const back = (await readOutboxRecord(itemId))!;
    expect(back.state).toBe("sent");
    expect(Array.from(await openLocalCopy(second.recipientKey, second.recipientPublicKey, back, installationId)).join()).toBe(Array.from(proposal).join());

    await deleteOutboxRecord(itemId);
    expect(await readOutboxRecord(itemId)).toBe(undefined);
    expect((await listOutbox()).length).toBe(1);
    await eraseAll();
  });

  it("is emptied by erasing, along with the other two stores", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    await enrolled(prf);
    await writeMirror({ highestVersion: 1, envelope: new Uint8Array(40), envelopeVersion: 1, createdAtMs: 1, interfaceLanguage: "en" });
    await writeOutboxRecord(record("queued"));
    await writeOutboxRecord(record("failed", { itemId: "00000000-0000-4000-8000-000000000003", reason: "invalid_item" }));
    expect((await listOutbox()).length).toBe(2);
    await eraseAll();
    expect(await listOutbox()).toEqual([]);
    expect(await readDevice()).toBe(undefined);
    expect(await readMirror()).toBe(undefined);
  });

  it("is a store of its own: keyPath itemId, and a record is keyed by its itemId", async () => {
    await eraseAll();
    await writeOutboxRecord(record("queued"));
    await writeOutboxRecord(record("sent", { updatedAtMs: 3000 })); // the same item: replaced
    const all = await listOutbox();
    expect(all.length).toBe(1);
    expect(all[0]!.state).toBe("sent");
    const db = await rawOpen();
    try {
      const store = db.transaction("outbox").objectStore("outbox");
      expect(store.keyPath).toBe("itemId");
    } finally {
      db.close();
    }
    await eraseAll();
  });
});

// ---- Raw IndexedDB, for the upgrade and the plaintext scan ----

function promised<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => {
      resolve(r.result);
    };
    r.onerror = () => {
      reject(r.error ?? new Error("IndexedDB request failed"));
    };
  });
}

function rawOpen(version?: number, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  const open = version === undefined ? indexedDB.open(databaseName) : indexedDB.open(databaseName, version);
  if (upgrade) {
    open.onupgradeneeded = () => {
      upgrade(open.result);
    };
  }

  return promised(open);
}

async function deleteDatabase(): Promise<void> {
  await promised(indexedDB.deleteDatabase(databaseName) as unknown as IDBRequest<undefined>);
}

async function allValues(db: IDBDatabase): Promise<{ store: string; keys: unknown[]; values: unknown[] }[]> {
  const out: { store: string; keys: unknown[]; values: unknown[] }[] = [];
  for (const name of Array.from(db.objectStoreNames)) {
    const store = db.transaction(name).objectStore(name);
    out.push({ store: name, keys: await promised(store.getAllKeys()), values: await promised(store.getAll()) });
  }

  return out;
}

describe("the upgrade from version 1", () => {
  it("creates the outbox in place, keeps the device and the mirror, and the device still unlocks", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    await enrolled(prf);
    const device = (await readDevice())!;
    await writeMirror({ highestVersion: 7, envelope: new Uint8Array(33).fill(9), envelopeVersion: 7, createdAtMs: 123, interfaceLanguage: "fr" });
    const mirror = (await readMirror())!;

    // Rebuild the database as Phase 1 wrote it: version 1, the stores device and mirror, nothing else.
    await deleteDatabase();
    const v1 = await rawOpen(1, (db) => {
      db.createObjectStore("device");
      db.createObjectStore("mirror");
    });
    const write = v1.transaction(["device", "mirror"], "readwrite");
    write.objectStore("device").put(device, "self");
    write.objectStore("mirror").put(mirror, "latest");
    await new Promise<void>((resolve, reject) => {
      write.oncomplete = () => {
        resolve();
      };
      write.onerror = () => {
        reject(write.error ?? new Error("v1 write failed"));
      };
    });
    expect(v1.version).toBe(1);
    expect(Array.from(v1.objectStoreNames).sort().join()).toBe("device,mirror");
    v1.close();

    // Phase 2 code opens it: the upgrade runs, and unlocking still works.
    const keys = await unlock(await wrappingKey(prf));
    expect(keys.recipientKey.extractable).toBe(false);
    const after = await rawOpen();
    try {
      expect(after.version).toBe(databaseVersion);
      expect(Array.from(after.objectStoreNames).sort().join()).toBe("device,mirror,outbox");
      expect(after.transaction("outbox").objectStore("outbox").keyPath).toBe("itemId");
    } finally {
      after.close();
    }
    const keptDevice: DeviceRecord = (await readDevice())!;
    expect(keptDevice.label).toBe(device.label);
    expect(Array.from(keptDevice.wrappedRecipientKey.bytes).join()).toBe(Array.from(device.wrappedRecipientKey.bytes).join());
    expect((await readMirror())!.highestVersion).toBe(7);
    expect(await listOutbox()).toEqual([]);

    // The outbox works on the upgraded database.
    const local = await sealLocalCopy(keys.recipientPublicKey, itemId, installationId, utf8("{}"));
    await writeOutboxRecord(record("queued", { local }));
    expect((await listOutbox()).length).toBe(1);
    await eraseAll();
  });

  it("creates all three stores on a fresh install", async () => {
    await deleteDatabase();
    await readDevice();
    const db = await rawOpen();
    try {
      expect(db.version).toBe(databaseVersion);
      expect(Array.from(db.objectStoreNames).sort().join()).toBe("device,mirror,outbox");
    } finally {
      db.close();
    }
    await eraseAll();
  });
});

// ---- No plaintext in IndexedDB ----

/** True when needle occurs in value: strings, keys, and bytes read as UTF-8 and as Latin-1, recursively. */
function holds(value: unknown, needle: string): boolean {
  const bytes = utf8(needle);
  const hasBytes = (data: Uint8Array): boolean => {
    for (let i = 0; i + bytes.length <= data.length; i++) {
      if (bytes.every((b, j) => data[i + j] === b)) {
        return true;
      }
    }

    return false;
  };
  if (typeof value === "string") {
    return value.includes(needle);
  }
  if (value instanceof ArrayBuffer) {
    return holds(new Uint8Array(value), needle);
  }
  if (ArrayBuffer.isView(value)) {
    const data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const latin1 = Array.from(data, (b) => String.fromCharCode(b)).join("");

    return hasBytes(data) || new TextDecoder().decode(data).includes(needle) || latin1.includes(needle);
  }
  if (Array.isArray(value)) {
    return value.some((v) => holds(v, needle));
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).some(([k, v]) => k.includes(needle) || holds(v, needle));
  }

  return false;
}

describe("no plaintext in IndexedDB", () => {
  // Item IDs are stored in the clear and are random, so one may contain any four digits. This one holds
  // the digits of every note below: the scans must look for text that no ID can contain.
  const digitsItemId = "91917373-3131-4000-8000-000000000000";

  it("finds a needle where there is one (the scan itself works)", () => {
    expect(holds({ a: [new Uint8Array(utf8("xx needle yy"))] }, "needle")).toBe(true);
    expect(holds({ a: new Uint8Array(utf8("xx needle yy")).buffer }, "needle")).toBe(true);
    expect(holds({ needle: 1 }, "needle")).toBe(true);
    expect(holds({ a: [1, "ne", "edle"], b: new Uint8Array(4) }, "needle")).toBe(false);
  });

  it("holds neither the payee name nor the note, in any store, as text or as bytes", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const keys = await enrolled(prf);
    const phone = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const phonePublic = new Uint8Array(await crypto.subtle.exportKey("raw", phone.publicKey));
    const payee = "Zebra Bakery 4242";
    const note = "private note about a loan 9191";
    const { record: queued } = await queueItem({
      keys, nowMs: 1_790_000_000_000,
      device: { installationId, deviceId: "11111111-2222-4333-8444-5555555555aa", phoneInboxPublicKey: phonePublic },
      proposal: expenseProposal(payee, note),
      itemId: digitsItemId,
    });
    await writeOutboxRecord(queued);
    await writeMirror({ highestVersion: 1, envelope: utf8("ciphertext only"), envelopeVersion: 1, createdAtMs: 1, interfaceLanguage: "en" });

    const db = await rawOpen();
    try {
      const stores = await allValues(db);
      expect(stores.map((s) => s.store).sort().join()).toBe("device,mirror,outbox");
      expect(stores.find((s) => s.store === "outbox")!.values.length).toBe(1);
      for (const needle of [payee, note, "Zebra", "loan 9191", "private note", "transaction.create"]) {
        for (const s of stores) {
          if (holds(s.values, needle) || holds(s.keys, needle)) {
            throw new Error(`${needle} is stored in plaintext in ${s.store}`);
          }
        }
      }
    } finally {
      db.close();
    }
    // The copy does open with the key, so the check above is not passing on an empty record.
    const back = (await readOutboxRecord(queued.itemId))!;
    const opened = new TextDecoder().decode(await openLocalCopy(keys.recipientKey, keys.recipientPublicKey, back, installationId));
    expect(opened.includes(payee) && opened.includes(note)).toBe(true);
    await eraseAll();
  });

  it("holds no plaintext of an update either: not the new note, not the base note, not the transaction ID", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const keys = await enrolled(prf);
    const phone = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const phonePublic = new Uint8Array(await crypto.subtle.exportKey("raw", phone.publicKey));
    const { record: queued } = await queueItem({
      keys, nowMs: 1_790_000_000_000,
      device: { installationId, deviceId: "11111111-2222-4333-8444-5555555555aa", phoneInboxPublicKey: phonePublic },
      proposal: {
        type: "update",
        update: {
          transaction_id: "7E57ED00-0000-4000-8000-00000000AAAA", base_semantic_revision: 3,
          base: { note: { note: "old private note 3131" } }, changes: { note: { note: "new private note 7373" } },
        },
      },
      itemId: digitsItemId,
    });
    await writeOutboxRecord(queued);
    const db = await rawOpen();
    try {
      for (const s of await allValues(db)) {
        for (const needle of ["private note", "note 7373", "note 3131", "7E57ED00", "transaction.update", "base_semantic_revision"]) {
          if (holds(s.values, needle) || holds(s.keys, needle)) {
            throw new Error(`${needle} is stored in plaintext in ${s.store}`);
          }
        }
      }
    } finally {
      db.close();
    }
    const back = (await readOutboxRecord(queued.itemId))!;
    const opened = new TextDecoder().decode(await openLocalCopy(keys.recipientKey, keys.recipientPublicKey, back, installationId));
    expect(opened.includes("new private note 7373") && opened.includes("old private note 3131")).toBe(true);
    // Erasing empties it, a conflicted record included.
    await writeOutboxRecord({ ...queued, state: "conflicted" });
    await eraseAll();
    expect(await listOutbox()).toEqual([]);
  });
});
