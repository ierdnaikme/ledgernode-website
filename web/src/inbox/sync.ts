// The outbox in the worker: posting entries, settling each
// record by the server's answer, reconciling with GET /v1/inbox/mine, withdrawing, and the actions
// the entry list offers. It signs and opens local copies with the keys the key store unwrapped
// after unlock, so every operation here needs them. Nothing leaves the worker but state.
//
// Concurrency: every public method runs through one promise chain (#serial), so a post, a
// reconcile, a withdrawal and a result never interleave on the records. The worker also handles one
// message at a time, so the chain only matters for a caller that does not go through the worker.
// No window, no document.

import type { Bytes } from "../crypto/bytes";
import { type Response, unknownId } from "../db/protocol";
import type { PairedDevice, WithdrawnTombstone } from "../keystore/idb";
import {
  markWithdrawnCarried,
  markWithdrawnKnown,
  readDevice,
  readWithdrawnTombstones,
  recordWithdrawnTombstone,
  removeWithdrawnTombstones,
} from "../keystore/idb";
import type { BrowserKeys } from "../keystore/keystore";
import { ApiClient, ApiError, NetworkError, eraseCodes } from "../net/api";
import { SpecError } from "../spec/errors";
import type { Inbox } from "../spec/mirror";
import { type ChangeProposal, type DecodedProposal, decodeChange, isChange } from "../spec/changes";
import { type FileSummary, fileSummary } from "../spec/file";
import type { Proposal } from "../spec/proposal";
import { maxWithdrawn, withdrawAccepted } from "../spec/withdraw";
import { type DroppedFile, FileDropError, type FileUploader, prepareFileDrop, xhrUploader } from "../files/upload";
import { type QueueInput, queueItem } from "./item";
import { applyOutcomes } from "./outcomes";
import { ChangeWaitingError, type PendingChange, PendingIndex, pendingOf, transactionIdOf, waitingStates } from "./pending";
import {
  type OutboxRecord,
  type OutboxState,
  type OutboxStore,
  OutboxTransitionError,
  applyTransition,
  idbOutbox,
  openLocalCopy,
  transition,
} from "./outbox";

/** The three calls the outbox makes to the server. */
export interface InboxApi {
  /** POST /v1/inbox. Rejects with ApiError or NetworkError. */
  post(item: Bytes): Promise<void>;
  /** GET /v1/inbox/mine: the IDs of the waiting items. */
  mine(): Promise<Set<string>>;
  /** DELETE /v1/inbox/{id}. A 404 is an ApiError with code not_found. */
  withdraw(itemId: string): Promise<void>;
}

/** The InboxApi over the browser's HTTP client and bearer token. */
export function inboxApi(client: ApiClient, token: string): InboxApi {
  return {
    async post(item) {
      await client.postItem(token, item as Uint8Array<ArrayBuffer>);
    },
    async mine() {
      return new Set(await client.inboxMine(token));
    },
    async withdraw(itemId) {
      await client.withdrawItem(token, itemId);
    },
  };
}

/** The answers that mean the server will never take this item: the entry is failed, not retried. */
const refusals: ReadonlySet<string> = new Set(["item_conflict", "payload_too_large", "unsupported_media_type", "invalid_item", "bad_request"]);

/**
 * What the UI needs beyond the records.
 * - full: some entry waits because the server's inbox is full. It is retried after the next
 *   ingest (the phone has to review the waiting entries first), not on the back-off. In memory only:
 *   nothing in IndexedDB records it, and a reload finds it again on the first post.
 * - retry: some entry could not be posted for a reason that may pass (offline, 429, 5xx); a later
 *   reconcile posts the same bytes again.
 */
export interface Status {
  full: boolean;
  retry: boolean;
}

/**
 * A record as the list shows it: no bytes, and the decrypted proposal when the copy opens. A create
 * has `proposal`; an update, deletion or review answer has `change`; a file has `file`, its name,
 * type and size only (never the key that opens its body).
 */
export interface Entry {
  itemId: string;
  createdAtMs: number;
  updatedAtMs: number;
  state: OutboxState;
  reason: string | null;
  proposal: Proposal | null;
  change: ChangeProposal | null;
  file: FileSummary | null;
}

/**
 * A file the phone imported (an `applied` result for a file entry), for the Waiting panel's short-lived
 * "Imported on your iPhone" row. The outbox record is deleted as for any applied entry; this summary
 * lives only in the worker's memory, so it goes with Dismiss, a lock or a reload, and is never stored.
 */
export interface ImportedFile {
  itemId: string;
  file: FileSummary;
  importedAtMs: number;
}

/** Why a reconcile runs: after an ingest, a reconnect or an unlock, or on the retry timer. */
export type ReconcileReason = "ingest" | "retry";

export interface TombstoneStore {
  list(): Promise<WithdrawnTombstone[]>;
  record(itemId: string, withdrawnAtMs: number): Promise<void>;
  remove(itemIds: ReadonlySet<string>): Promise<void>;
  /** The signed list of the item carriedBy names these items. */
  carried(itemIds: ReadonlySet<string>, carriedBy: string): Promise<void>;
  /** The phone decided these items, so it has read the lists they carried. */
  known(decided: ReadonlySet<string>): Promise<void>;
}

const idbTombstones: TombstoneStore = {
  list: readWithdrawnTombstones,
  record: recordWithdrawnTombstone,
  remove: removeWithdrawnTombstones,
  carried: markWithdrawnCarried,
  known: markWithdrawnKnown,
};

export interface OutboxSyncOptions {
  api: InboxApi;
  store?: OutboxStore;
  tombstones?: TombstoneStore;
  /** The keys unwrapped after unlock. */
  keys: () => BrowserKeys;
  device: Pick<PairedDevice, "installationId" | "deviceId" | "phoneInboxPublicKey">;
  now?: () => number;
}

export class OutboxSync {
  readonly #api: InboxApi;
  readonly #store: OutboxStore;
  readonly #tombstones: TombstoneStore;
  readonly #pending = new PendingIndex();
  #indexed = false;
  readonly #keys: () => BrowserKeys;
  readonly #device: OutboxSyncOptions["device"];
  readonly #now: () => number;
  #chain: Promise<unknown> = Promise.resolve();
  /** Entries the server refused with inbox_full since the last ingest-driven pass. */
  readonly #blocked = new Set<string>();
  #retry = false;
  /** Whether the phone reads a list of withdrawn items (the last snapshot's inbox.accepts). */
  #tellsWithdrawn = false;
  /** Files imported since this outbox was opened, newest first (memory only). */
  #imported: ImportedFile[] = [];

  constructor(options: OutboxSyncOptions) {
    this.#api = options.api;
    this.#store = this.#tracked(options.store ?? idbOutbox);
    this.#tombstones = options.tombstones ?? idbTombstones;
    this.#keys = options.keys;
    this.#device = options.device;
    this.#now = options.now ?? Date.now;
  }

  /** The store, with the pending index kept up to date on every write (E11). */
  #tracked(store: OutboxStore): OutboxStore {
    return {
      list: () => store.list(),
      get: (itemId) => store.get(itemId),
      put: async (record) => {
        await store.put(record);
        await this.#track(record);
      },
      delete: async (itemId) => {
        await store.delete(itemId);
        this.#pending.drop(itemId);
      },
    };
  }

  async #track(record: OutboxRecord): Promise<void> {
    this.#pending.drop(record.itemId);
    if (!waitingStates.includes(record.state)) {
      return;
    }
    const decoded = await this.#decoded(record);
    // A waiting change marks its transaction (E11); an entry or a file names none.
    if (decoded !== null && decoded.type !== "create" && decoded.type !== "file") {
      this.#pending.set(pendingOf(record.itemId, decoded));
    }
  }

  /** Builds the index once per OutboxSync (after unlock or reload) by opening the waiting copies. */
  async #ensureIndex(): Promise<void> {
    if (this.#indexed) {
      return;
    }
    this.#pending.clear();
    for (const record of await this.#store.list()) {
      await this.#track(record);
    }
    this.#indexed = true;
  }

  /** The waiting changes, by transaction and kind (E11). */
  pending(): Promise<PendingChange[]> {
    return this.#serial(async () => {
      await this.#ensureIndex();

      return this.#pending.list();
    });
  }

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(run, run);
    this.#chain = next.catch(() => undefined);

    return next;
  }

  get status(): Status {
    return { full: this.#blocked.size > 0, retry: this.#retry };
  }

  // ---- Posting ----

  /**
   * Posts a record's bytes and settles it by the answer ("Browser flow", the answer table):
   * 200 sent; offline, 429 and 5xx stay queued and ask for a retry; 409 inbox_full stays queued and
   * waits for the next ingest; 409 item_conflict, 413, 415 and 422 fail for good; an erase code
   * rejects (the caller erases the browser).
   */
  async #post(record: OutboxRecord): Promise<OutboxRecord> {
    try {
      await this.#api.post(record.item);
    } catch (error) {
      if (error instanceof ApiError) {
        if (eraseCodes.has(error.code)) {
          throw error;
        }
        if (error.code === "inbox_full") {
          this.#blocked.add(record.itemId);

          return record;
        }
        if (refusals.has(error.code)) {
          this.#blocked.delete(record.itemId);

          return (await this.#move(record, { type: "refused", code: error.code })) ?? record;
        }
        this.#retry = true; // rate_limited, internal and anything unexpected: the same bytes again later

        return record;
      }
      if (error instanceof NetworkError) {
        this.#retry = true;

        return record;
      }
      throw error;
    }
    this.#blocked.delete(record.itemId);

    return (await this.#move(record, { type: "accepted" })) ?? record;
  }

  async #move(record: OutboxRecord, event: Parameters<typeof transition>[1]): Promise<OutboxRecord | undefined> {
    return applyTransition(this.#store, record, transition(record, event, this.#now()));
  }

  /**
   * The items to name in the next signed list (inbox.md part 8): what this browser took back and the
   * phone may not know yet, those no list has named first, then the newest. An item whose record
   * could still be sent again is not taken back for good, so it is left out.
   */
  async #withdrawn(): Promise<string[]> {
    if (!this.#tellsWithdrawn) {
      return [];
    }
    const unknown = (await this.#tombstones.list())
      .filter((t) => t.known !== true)
      .sort((a, b) => Number(a.carriedBy !== undefined) - Number(b.carriedBy !== undefined) || b.withdrawnAtMs - a.withdrawnAtMs);
    const out: string[] = [];
    for (const { itemId } of unknown) {
      if (out.length === maxWithdrawn) {
        break;
      }
      const record = await this.#store.get(itemId);
      if (record === undefined || record.state === "withdrawn") {
        out.push(itemId);
      }
    }

    return out;
  }

  /** Builds and signs an item with the list of withdrawn items, and stores it as queued. */
  async #queue(input: Pick<QueueInput, "proposal" | "itemId">): Promise<OutboxRecord> {
    const { record, withdrawn } = await queueItem({ ...input, keys: this.#keys(), device: this.#device, nowMs: this.#now(), withdrawn: await this.#withdrawn() });
    await this.#store.put(record);
    await this.#tombstones.carried(new Set(withdrawn), record.itemId);

    return record;
  }

  /**
   * Builds, signs and stores an entry as queued, then posts it. replaces is the entry this one
   * corrects ("Edit"): once the new record is stored the old one is dismissed.
   */
  propose(proposal: Proposal | ChangeProposal, replaces?: string): Promise<{ entry: Entry; status: Status }> {
    return this.#serial(async () => {
      await this.#ensureIndex();
      if (isChange(proposal)) {
        // E11: one waiting change of each kind per transaction. Correcting the waiting one is "Edit".
        const waiting = this.#pending.find(transactionIdOf(proposal), proposal.type);
        if (waiting !== undefined && waiting.itemId !== replaces) {
          throw new ChangeWaitingError(`a ${proposal.type} for this transaction is already waiting`);
        }
      }
      const queued = await this.#queue({ proposal });
      if (replaces !== undefined) {
        const old = await this.#store.get(replaces);
        if (old !== undefined) {
          if (old.state === "sent" || old.state === "processed" || old.state === "withdrawn") {
            await this.#tombstones.record(old.itemId, this.#now());
          }
          await this.#move(old, { type: "dismiss" }).catch((error: unknown) => {
            if (!(error instanceof OutboxTransitionError)) {
              throw error;
            }
          });
        }
      }
      const entry = await this.#view(await this.#post(queued));

      return { entry, status: this.status };
    });
  }

  /**
   * Stores and posts the item of a file whose body the server already holds (inbox.md 7.6: only after
   * the upload's 200). A file is never an "Edit" of another entry.
   */
  proposeFile(dropped: DroppedFile): Promise<{ entry: Entry; status: Status }> {
    return this.#serial(async () => {
      await this.#ensureIndex();
      const queued = await this.#queue({ proposal: { type: "file", file: dropped.file }, itemId: dropped.itemId });
      const entry = await this.#view(await this.#post(queued));

      return { entry, status: this.status };
    });
  }

  // ---- Reconciling ----

  /**
   * With no queued or sent entry it does nothing (api.md: only a browser with entries waiting
   * asks). Otherwise GET /v1/inbox/mine, then: a sent entry no longer listed becomes processed, a queued entry that
   * is listed becomes sent, and the other queued entries are posted again (the same bytes, so the
   * retry is idempotent). A retry-timer pass leaves the inbox_full entries alone; a pass after an
   * ingest, a reconnect or an unlock posts them again.
   */
  reconcile(reason: ReconcileReason): Promise<Status> {
    return this.#serial(async () => {
      this.#retry = false;
      // api.md: only a browser with entries waiting (queued or sent) asks the server.
      if (!(await this.#store.list()).some((r) => r.state === "queued" || r.state === "sent")) {
        this.#blocked.clear();

        return this.status;
      }
      let listed: Set<string>;
      try {
        listed = await this.#api.mine();
      } catch (error) {
        if (error instanceof ApiError && eraseCodes.has(error.code)) {
          throw error;
        }
        if (error instanceof ApiError || error instanceof NetworkError) {
          this.#retry = true;

          return this.status;
        }
        throw error;
      }
      const records = await this.#store.list();
      const known = new Set(records.map((r) => r.itemId));
      for (const id of this.#blocked) {
        if (!known.has(id)) {
          this.#blocked.delete(id);
        }
      }
      for (const record of records) {
        if (record.state === "sent" && !listed.has(record.itemId)) {
          await this.#move(record, { type: "gone" });
        } else if (record.state === "queued") {
          if (listed.has(record.itemId)) {
            this.#blocked.delete(record.itemId);
            await this.#move(record, { type: "accepted" });
          } else if (reason === "ingest" || !this.#blocked.has(record.itemId)) {
            await this.#post(record);
          }
        }
      }

      return this.status;
    });
  }

  /**
   * Applies the results of a 1.2 snapshot (outcomes.ts). A file entry that the phone imported is
   * deleted like any applied entry, and remembered in memory for the Waiting panel (ImportedFile).
   * Returns any previously withdrawn item IDs that the phone nevertheless applied before deletion.
   */
  outcomes(inbox: Inbox | null): Promise<string[]> {
    return this.#serial(async () => {
      this.#tellsWithdrawn = inbox?.accepts.includes(withdrawAccepted) ?? false;
      const files = new Map<string, FileSummary>();
      if (inbox !== null && inbox.outcomes.some((o) => o.outcome === "applied")) {
        const applied = new Set(inbox.outcomes.filter((o) => o.outcome === "applied").map((o) => o.item_id));
        for (const record of await this.#store.list()) {
          if (applied.has(record.itemId)) {
            const decoded = await this.#decoded(record);
            if (decoded?.type === "file") {
              files.set(record.itemId, fileSummary(decoded.file));
            }
          }
        }
      }
      const tombstones = new Set((await this.#tombstones.list()).map((t) => t.itemId));
      const report = await applyOutcomes(this.#store, inbox, this.#device.deviceId, this.#now(), tombstones);
      if (report.lateApplied.length > 0) {
        await this.#tombstones.remove(new Set(report.lateApplied));
      }
      // A decided item was read to its end, its list included. An invalid one may not have been.
      const decided = (inbox?.outcomes ?? []).filter((o) => o.browser_device_id === this.#device.deviceId && o.outcome !== "invalid");
      if (tombstones.size > 0 && decided.length > 0) {
        await this.#tombstones.known(new Set(decided.map((o) => o.item_id)));
      }
      const fresh = report.deleted.flatMap((itemId) => {
        const file = files.get(itemId);

        return file === undefined ? [] : [{ itemId, file, importedAtMs: this.#now() }];
      });
      if (fresh.length > 0) {
        const known = new Set(fresh.map((f) => f.itemId));
        this.#imported = [...fresh.reverse(), ...this.#imported.filter((f) => !known.has(f.itemId))];
      }

      return report.lateApplied;
    });
  }

  /** "Dismiss" on an imported file's row: forgets the summary. Nothing is stored either way. */
  dismissImported(itemId: string): void {
    this.#imported = this.#imported.filter((f) => f.itemId !== itemId);
  }

  // ---- Actions ----

  async #need(itemId: string): Promise<OutboxRecord> {
    const record = await this.#store.get(itemId);
    if (record === undefined) {
      throw new Error(`no such entry ${itemId}`);
    }

    return record;
  }

  /**
   * "Withdraw" on a queued or sent entry: DELETE /v1/inbox/{id}. 204 makes it withdrawn. A 404 on a
   * sent entry means the server no longer holds it, so the phone has already taken it: it becomes
   * processed, and the caller says the phone may still add it. A 404 on a queued entry means the
   * server never stored it: it is withdrawn. Offline, a queued entry is withdrawn locally and a sent
   * one stays as it is (the call rejects). The spec's api.md does not say what 404 means to the
   * browser; this is the reading of its rules (a withdrawn item is deleted, an acknowledged one is
   * gone).
   */
  async #withdraw(record: OutboxRecord): Promise<OutboxRecord> {
    const settle = async (type: "gone" | "withdraw"): Promise<OutboxRecord> => {
      this.#blocked.delete(record.itemId);
      const next = (await this.#move(record, { type })) ?? record;
      // A queued record gets a tombstone too: its post may have reached the server with the answer lost.
      await this.#tombstones.record(record.itemId, this.#now());

      return next;
    };
    try {
      await this.#api.withdraw(record.itemId);
    } catch (error) {
      if (error instanceof ApiError && error.code === "not_found") {
        return settle(record.state === "sent" ? "gone" : "withdraw");
      }
      if (error instanceof NetworkError && record.state === "queued") {
        return settle("withdraw");
      }
      throw error;
    }

    return settle("withdraw");
  }

  withdraw(itemId: string): Promise<Entry> {
    return this.#serial(async () => this.#view(await this.#withdraw(await this.#need(itemId))));
  }

  /**
   * "Edit" / "Edit and send again": withdraws a queued or sent entry first, then returns the
   * decrypted proposal for the form. The corrected entry is a new item: propose it with
   * replaces set to this entry. If the entry could not be withdrawn in time (the phone took it),
   * proposal is null and state says what happened.
   */
  edit(itemId: string): Promise<{ state: OutboxState; proposal: Proposal | null; change: ChangeProposal | null }> {
    return this.#serial(async () => {
      let record = await this.#need(itemId);
      if (record.state === "queued" || record.state === "sent") {
        record = await this.#withdraw(record);
      }
      if (!["withdrawn", "declined", "invalid", "failed", "conflicted"].includes(record.state)) {
        return { state: record.state, proposal: null, change: null };
      }
      const decoded = await this.#decoded(record);

      return { state: record.state, ...split(decoded) };
    });
  }

  /** "Send again" on a processed entry older than 24 hours: the same bytes, posted again. */
  resend(itemId: string): Promise<{ entry: Entry; status: Status }> {
    return this.#serial(async () => {
      const record = await this.#need(itemId);
      if ((await this.#decoded(record))?.type === "file") {
        // E21: its body may be gone from the server; the owner drops the file again.
        throw new Error("a file is sent again by dropping it again");
      }
      const queued = await this.#move(record, { type: "resend" });
      const entry = await this.#view(queued === undefined ? record : await this.#post(queued));

      return { entry, status: this.status };
    });
  }

  /** "Dismiss". */
  dismiss(itemId: string): Promise<void> {
    return this.#serial(async () => {
      const record = await this.#need(itemId);
      this.#blocked.delete(itemId);
      await this.#move(record, { type: "dismiss" });
    });
  }

  // ---- The list ----

  async #decoded(record: OutboxRecord): Promise<DecodedProposal | null> {
    const keys = this.#keys();
    try {
      return decodeChange(await openLocalCopy(keys.recipientKey, keys.recipientPublicKey, record, this.#device.installationId));
    } catch (error) {
      if (error instanceof SpecError || (error instanceof Error && error.name === "LocalCopyError")) {
        return null; // a copy that does not open or decode is shown without its contents
      }
      throw error;
    }
  }

  async #view(record: OutboxRecord): Promise<Entry> {
    const decoded = await this.#decoded(record);

    return {
      itemId: record.itemId,
      createdAtMs: record.createdAtMs,
      updatedAtMs: record.updatedAtMs,
      state: record.state,
      reason: record.reason,
      ...split(decoded),
    };
  }

  /** Every entry, oldest first, with its proposal opened in the worker. */
  list(): Promise<{ entries: Entry[]; status: Status; pending: PendingChange[]; imported: ImportedFile[] }> {
    return this.#serial(async () => {
      await this.#ensureIndex();
      const entries: Entry[] = [];
      for (const record of await this.#store.list()) {
        entries.push(await this.#view(record));
      }

      return { entries, status: this.status, pending: this.#pending.list(), imported: [...this.#imported] };
    });
  }
}

/** A decoded proposal as the three Entry members: a create's proposal, a change, or a file's summary. */
function split(decoded: DecodedProposal | null): { proposal: Proposal | null; change: ChangeProposal | null; file: FileSummary | null } {
  if (decoded === null) {
    return { proposal: null, change: null, file: null };
  }
  switch (decoded.type) {
    case "create":
      return { proposal: decoded.proposal, change: null, file: null };
    case "file":
      return { proposal: null, change: null, file: fileSummary(decoded.file) };
    default:
      return { proposal: null, change: decoded, file: null };
  }
}

// ---- The worker's handler ----

export type InboxRequest = { readonly id: number; readonly type: string; readonly [key: string]: unknown };

type HandlerResponse = Response | ({ readonly id: number; readonly ok: true; readonly type: string } & Record<string, unknown>);

export interface InboxHandler {
  /** Handles an inbox.* message; undefined for any other message. */
  handle(message: unknown): Promise<HandlerResponse> | undefined;
  /**
   * Handles inbox.dropFile beside the worker's queue: reading, sealing and uploading a file can take
   * minutes, and must not hold back queries and ingests. notify posts the upload's progress
   * (inbox.progress notices). serialize runs the last step, storing and posting the item, in the
   * worker's queue like every other outbox change. Undefined for any other message.
   */
  drop(message: unknown, notify: (notice: { id: number; type: string; loaded: number; total: number }) => void, serialize: <T>(run: () => Promise<T>) => Promise<T>): Promise<HandlerResponse> | undefined;
}

export interface InboxHandlerOptions {
  /** The keys the key store holds, or undefined while locked. */
  keys: () => BrowserKeys | undefined;
  /** The unsealed bearer token held in worker memory while unlocked (falls back to legacy device.token). */
  token?: () => string | undefined;
  /** Replaces fetch, for tests. */
  fetch?: typeof fetch;
  /** Replaces the XMLHttpRequest uploader of file bodies, for tests. */
  upload?: (token: string) => FileUploader;
  now?: () => number;
}

function pairedDevice(record: Awaited<ReturnType<typeof readDevice>>): PairedDevice {
  if (record === undefined || record.stage !== "paired") {
    throw new Error("this browser is not paired");
  }

  return record;
}

/**
 * The inbox half of the worker. Each message reads the paired device record (pins) and the
 * in-memory unsealed bearer token, running against one OutboxSync per set of keys so inbox_full's
 * in-memory state survives between messages while the browser stays unlocked.
 */
export function createInboxHandler(options: InboxHandlerOptions): InboxHandler {
  let current: { keys: BrowserKeys; token: string; sync: OutboxSync } | undefined;

  async function resolveSession(): Promise<{ device: PairedDevice; token: string; sync: OutboxSync }> {
    const keys = options.keys();
    if (keys === undefined) {
      throw new Error("locked: unlock before using the outbox");
    }
    const device = pairedDevice(await readDevice());
    const token = options.token?.() ?? device.token;
    if (token === undefined) {
      throw new Error("locked: unlock before using the outbox");
    }
    if (current === undefined || current.keys !== keys || current.token !== token) {
      const api = new ApiClient(options.fetch === undefined ? {} : { fetch: options.fetch });
      current = {
        keys,
        token,
        sync: new OutboxSync({ api: inboxApi(api, token), keys: () => keys, device, ...(options.now === undefined ? {} : { now: options.now }) }),
      };
    }

    return { device, token, sync: current.sync };
  }

  return {
    handle(message) {
      if (typeof message !== "object" || message === null) {
        return undefined;
      }
      const request = message as { id?: unknown; type?: unknown; [key: string]: unknown };
      if (typeof request.type !== "string" || !request.type.startsWith("inbox.")) {
        return undefined;
      }
      const id = typeof request.id === "number" ? request.id : unknownId;

      return (async () => {
        try {
          if (typeof request.id !== "number") {
            throw new Error("malformed message: id must be a number");
          }
          const { sync } = await resolveSession();
          const itemId = request["itemId"];
          const text = (): string => {
            if (typeof itemId !== "string") {
              throw new Error(`malformed ${String(request.type)}: itemId`);
            }

            return itemId;
          };
          const ok = (data: Record<string, unknown>) => ({ id, ok: true as const, type: request.type as string, ...data });
          switch (request.type) {
            case "inbox.propose": {
              const replaces = request["replaces"];
              const result = await sync.propose(request["proposal"] as Proposal | ChangeProposal, typeof replaces === "string" ? replaces : undefined);

              return ok({ entry: result.entry, status: result.status });
            }
            case "inbox.list":
              return ok({ ...(await sync.list()) });
            case "inbox.withdraw":
              return ok({ entry: await sync.withdraw(text()), status: sync.status });
            case "inbox.edit":
              return ok({ ...(await sync.edit(text())), status: sync.status });
            case "inbox.resend": {
              const result = await sync.resend(text());

              return ok({ entry: result.entry, status: result.status });
            }
            case "inbox.pending":
              return ok({ pending: await sync.pending() });
            case "inbox.dismiss":
              await sync.dismiss(text());

              return ok({ status: sync.status });
            case "inbox.dismissImported":
              sync.dismissImported(text());

              return ok({ status: sync.status });
            case "inbox.reconcile":
              return ok({ status: await sync.reconcile(request["reason"] === "retry" ? "retry" : "ingest") });
            case "inbox.outcomes": {
              const lateApplied = await sync.outcomes((request["inbox"] ?? null) as Inbox | null);

              return ok({ status: sync.status, lateApplied });
            }
            default:
              throw new Error(`unknown message ${String(request.type)}`);
          }
        } catch (error) {
          return failure(id, error);
        }
      })();
    },
    drop(message, notify, serialize) {
      if (typeof message !== "object" || message === null || (message as { type?: unknown }).type !== "inbox.dropFile") {
        return undefined;
      }
      const request = message as { id?: unknown; file?: unknown; name?: unknown };
      const id = typeof request.id === "number" ? request.id : unknownId;

      return (async () => {
        try {
          if (typeof request.id !== "number" || !(request.file instanceof Blob) || typeof request.name !== "string") {
            throw new Error("malformed inbox.dropFile");
          }
          const { device, token, sync } = await resolveSession();
          const upload = options.upload ?? xhrUploader;
          const dropped = await prepareFileDrop({ file: request.file, name: request.name, installationId: device.installationId }, upload(token), (loaded, total) => {
            notify({ id, type: "inbox.progress", loaded, total });
          });
          const result = await serialize(() => sync.proposeFile(dropped));

          return { id, ok: true as const, type: "inbox.dropFile", entry: result.entry, status: result.status };
        } catch (error) {
          return failure(id, error);
        }
      })();
    },
  };
}

function failure(id: number, error: unknown): Response {
  const code =
    error instanceof ApiError || error instanceof SpecError || error instanceof ChangeWaitingError || error instanceof FileDropError ? error.code : undefined;

  return { id, ok: false as const, error: { message: error instanceof Error ? error.message : String(error), ...(code === undefined ? {} : { code }) } };
}
