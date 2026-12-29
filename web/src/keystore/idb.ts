// The browser's local state in IndexedDB (spec/web-pair.md, part 3): one database, "ln-web" at
// version 2, with the stores `device` (one record under "self"), `mirror` (one record under
// "latest") and `outbox` (one record per item, keyed by itemId). Version 1 had the first two; the
// upgrade creates `outbox` and leaves them as they are. It holds wrapped keys, pins, a bearer
// token and ciphertext, never plaintext ledger data. Both programs use this file, so it touches
// neither window nor document.

export const databaseName = "ln-web";
export const databaseVersion = 2;
const deviceStore = "device";
const mirrorStore = "mirror";
const outboxStore = "outbox";
const deviceKey = "self";
const mirrorKey = "latest";
const withdrawnKey = "withdrawn";

/** Maximum number of withdrawn-item tombstones retained in IndexedDB. */
export const maxWithdrawnTombstones = 1000;

/** An HPKE-sealed bearer token stored in IndexedDB instead of plaintext. */
export interface SealedToken {
  enc: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
}

/** Tombstone for a transmitted item that was later withdrawn or replaced: to tell the phone, and to detect late application. */
export interface WithdrawnTombstone {
  itemId: string;
  withdrawnAtMs: number;
  /** The last item whose signed list named this one (inbox.md part 8). */
  carriedBy?: string;
  /** The phone decided an item that named this one, so it knows. */
  known?: boolean;
}

/** A private key as pkcs8, wrapped with AES-256-GCM under the passkey-derived wrapping key. */
export interface WrappedKey {
  iv: Uint8Array<ArrayBuffer>;
  bytes: Uint8Array<ArrayBuffer>;
}

/** The members every enrolled browser has. */
export interface EnrolledDevice {
  stage: "enrolled";
  credentialId: Uint8Array<ArrayBuffer>;
  /** 32 random bytes, the PRF `eval.first` input. */
  prfSalt: Uint8Array<ArrayBuffer>;
  label: string;
  /** 65 bytes each. */
  recipientPublicKey: Uint8Array<ArrayBuffer>;
  signingPublicKey: Uint8Array<ArrayBuffer>;
  wrappedRecipientKey: WrappedKey;
  wrappedSigningKey: WrappedKey;
}

/** A paired browser adds the pins and its HPKE-sealed bearer token. */
export interface PairedDevice extends Omit<EnrolledDevice, "stage"> {
  stage: "paired";
  origin: string;
  installationId: string;
  deviceId: string;
  /** Bearer token sealed under this browser's non-extractable recipient key. */
  sealedToken?: SealedToken;
  /** Legacy plaintext token from earlier builds; migrated in-place to sealedToken on unlock. */
  token?: string;
  phoneDeviceId: string;
  phoneSigningPublicKey: Uint8Array<ArrayBuffer>;
  phoneInboxPublicKey: Uint8Array<ArrayBuffer>;
  pairedAtMs: number;
}

export type DeviceRecord = EnrolledDevice | PairedDevice;

/** The cached snapshot. The language is not secret; the lock screen uses it. */
export interface MirrorRecord {
  highestVersion: number;
  envelope: Uint8Array<ArrayBuffer>;
  envelopeVersion: number;
  createdAtMs: number;
  interfaceLanguage: string;
}

/** The states of an outbox record (web-pair.md part 3; "conflicted" from Phase 3). inbox/outbox.ts has the transitions. */
export type OutboxState = "queued" | "sent" | "processed" | "withdrawn" | "declined" | "invalid" | "failed" | "conflicted";

/** One entry the browser has proposed: the signed item and its own sealed copy. */
export interface OutboxRecord {
  itemId: string;
  createdAtMs: number;
  /** The time of the last state change. */
  updatedAtMs: number;
  state: OutboxState;
  /** For invalid, the result's reason; for failed, the server's error code; otherwise null. */
  reason: string | null;
  /** The signed item bytes, which only the phone can open. */
  item: Uint8Array<ArrayBuffer>;
  /** The proposal sealed with HPKE to the browser's own recipient key. */
  local: { enc: Uint8Array<ArrayBuffer>; ciphertext: Uint8Array<ArrayBuffer> };
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => {
      resolve(r.result);
    };
    r.onerror = () => {
      reject(r.error ?? new Error("IndexedDB request failed"));
    };
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve();
    };
    transaction.onabort = () => {
      reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    };
    transaction.onerror = () => {
      reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    };
  });
}

/**
 * Opens the database, creating the stores that are missing: all three on first use, and only
 * `outbox` when version 1 is upgraded in place. The caller closes it. Every operation here opens and
 * closes its own connection, so a second tab is blocked for moments at most. A connection also
 * closes itself when another tab asks to upgrade (versionchange), so an upgrade is never held up by
 * an idle connection of this code.
 */
export function openDatabase(): Promise<IDBDatabase> {
  const open = globalThis.indexedDB.open(databaseName, databaseVersion);
  open.onupgradeneeded = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains(deviceStore)) {
      db.createObjectStore(deviceStore);
    }
    if (!db.objectStoreNames.contains(mirrorStore)) {
      db.createObjectStore(mirrorStore);
    }
    if (!db.objectStoreNames.contains(outboxStore)) {
      db.createObjectStore(outboxStore, { keyPath: "itemId" });
    }
  };

  return request(open).then((db) => {
    db.onversionchange = () => {
      db.close();
    };

    return db;
  });
}

async function withStore<T>(store: string, mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase();
  try {
    const transaction = db.transaction(store, mode);
    const result = request(work(transaction.objectStore(store)));
    await done(transaction);

    return await result;
  } finally {
    db.close();
  }
}

export async function readDevice(): Promise<DeviceRecord | undefined> {
  return (await withStore<unknown>(deviceStore, "readonly", (s) => s.get(deviceKey))) as DeviceRecord | undefined;
}

export async function writeDevice(record: DeviceRecord): Promise<void> {
  await withStore(deviceStore, "readwrite", (s) => s.put(record, deviceKey));
}

export async function readMirror(): Promise<MirrorRecord | undefined> {
  return (await withStore<unknown>(mirrorStore, "readonly", (s) => s.get(mirrorKey))) as MirrorRecord | undefined;
}

/**
 * Stores the mirror record monotonically in one read-modify-write transaction: highestVersion
 * never decreases, and an older envelope never replaces a newer one. Returns the stored record.
 */
export async function writeMirror(record: MirrorRecord): Promise<MirrorRecord> {
  const db = await openDatabase();
  try {
    const transaction = db.transaction(mirrorStore, "readwrite");
    const store = transaction.objectStore(mirrorStore);
    const merged = await new Promise<MirrorRecord>((resolve, reject) => {
      const getReq = store.get(mirrorKey);
      getReq.onsuccess = () => {
        const stored = getReq.result as MirrorRecord | undefined;
        let next: MirrorRecord;
        if (stored === undefined) {
          next = record;
        } else {
          const highestVersion = Math.max(stored.highestVersion, record.highestVersion);
          const replaceEnvelope =
            record.envelope.byteLength > 0 && (stored.envelope.byteLength === 0 || record.envelopeVersion > stored.envelopeVersion);
          next = replaceEnvelope ? { ...record, highestVersion } : { ...stored, highestVersion };
        }
        const putReq = store.put(next, mirrorKey);
        putReq.onsuccess = () => {
          resolve(next);
        };
        putReq.onerror = () => {
          reject(putReq.error ?? new Error("IndexedDB put failed"));
        };
      };
      getReq.onerror = () => {
        reject(getReq.error ?? new Error("IndexedDB get failed"));
      };
    });
    await done(transaction);

    return merged;
  } finally {
    db.close();
  }
}

export async function writeOutboxRecord(record: OutboxRecord): Promise<void> {
  await withStore(outboxStore, "readwrite", (s) => s.put(record));
}

export async function readOutboxRecord(itemId: string): Promise<OutboxRecord | undefined> {
  return (await withStore<unknown>(outboxStore, "readonly", (s) => s.get(itemId))) as OutboxRecord | undefined;
}

export async function deleteOutboxRecord(itemId: string): Promise<void> {
  await withStore(outboxStore, "readwrite", (s) => s.delete(itemId));
}

/** Every outbox record, oldest first (by createdAtMs, then itemId). */
export async function listOutbox(): Promise<OutboxRecord[]> {
  const all = (await withStore<unknown[]>(outboxStore, "readonly", (s) => s.getAll())) as OutboxRecord[];

  return all.sort((a, b) => a.createdAtMs - b.createdAtMs || (a.itemId < b.itemId ? -1 : 1));
}

/** Reads the bounded list of withdrawn/replaced item tombstones (stored under mirror["withdrawn"]). */
export async function readWithdrawnTombstones(): Promise<WithdrawnTombstone[]> {
  const stored = (await withStore<unknown>(mirrorStore, "readonly", (s) => s.get(withdrawnKey))) as WithdrawnTombstone[] | undefined;

  return Array.isArray(stored) ? stored : [];
}

/** Changes the list in one transaction. change returns the list it was given to leave it as it is. */
async function updateWithdrawnTombstones(change: (current: WithdrawnTombstone[]) => WithdrawnTombstone[]): Promise<void> {
  const db = await openDatabase();
  try {
    const transaction = db.transaction(mirrorStore, "readwrite");
    const store = transaction.objectStore(mirrorStore);
    await new Promise<void>((resolve, reject) => {
      const getReq = store.get(withdrawnKey);
      getReq.onsuccess = () => {
        const current = Array.isArray(getReq.result) ? (getReq.result as WithdrawnTombstone[]) : [];
        const next = change(current);
        if (next === current) {
          resolve();

          return;
        }
        const writeReq = next.length === 0 ? store.delete(withdrawnKey) : store.put(next, withdrawnKey);
        writeReq.onsuccess = () => resolve();
        writeReq.onerror = () => reject(writeReq.error ?? new Error("IndexedDB write failed"));
      };
      getReq.onerror = () => reject(getReq.error ?? new Error("IndexedDB get failed"));
    });
    await done(transaction);
  } finally {
    db.close();
  }
}

/** Records a withdrawn/replaced item ID tombstone, keeping at most maxWithdrawnTombstones entries. */
export async function recordWithdrawnTombstone(itemId: string, withdrawnAtMs: number): Promise<void> {
  await updateWithdrawnTombstones((current) => [...current.filter((t) => t.itemId !== itemId), { itemId, withdrawnAtMs }].slice(-maxWithdrawnTombstones));
}

/** Notes that the signed list of the item carriedBy names these tombstones. */
export async function markWithdrawnCarried(itemIds: ReadonlySet<string>, carriedBy: string): Promise<void> {
  if (itemIds.size === 0) {
    return;
  }
  await updateWithdrawnTombstones((current) => current.map((t) => (itemIds.has(t.itemId) ? { ...t, carriedBy } : t)));
}

/** Notes that the phone decided these items, so it knows every tombstone they carried. */
export async function markWithdrawnKnown(decided: ReadonlySet<string>): Promise<void> {
  await updateWithdrawnTombstones((current) => {
    const news = (t: WithdrawnTombstone): boolean => t.known !== true && t.carriedBy !== undefined && decided.has(t.carriedBy);

    return current.some(news) ? current.map((t) => (news(t) ? { ...t, known: true } : t)) : current;
  });
}

/** Removes tombstones that have been observed and surfaced to the user. */
export async function removeWithdrawnTombstones(itemIds: ReadonlySet<string>): Promise<void> {
  if (itemIds.size === 0) {
    return;
  }
  await updateWithdrawnTombstones((current) => {
    const remaining = current.filter((t) => !itemIds.has(t.itemId));

    return remaining.length === current.length ? current : remaining;
  });
}

/**
 * Erases the whole local state: all three stores, in one transaction (web-pair.md part 3,
 * "Erasing"). Locking does not call this: it leaves the outbox in place.
 */
export async function eraseAll(): Promise<void> {
  const db = await openDatabase();
  try {
    const transaction = db.transaction([deviceStore, mirrorStore, outboxStore], "readwrite");
    transaction.objectStore(deviceStore).clear();
    transaction.objectStore(mirrorStore).clear();
    transaction.objectStore(outboxStore).clear();
    await done(transaction);
  } finally {
    db.close();
  }
}
