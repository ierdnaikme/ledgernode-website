// The browser's outbox:
// the record transitions as pure functions, and the sealed local copy of an entry. Storage is
// keystore/idb.ts. Nothing here talks to the server (M10b). No window, no document.

import { type Bytes, utf8 } from "../crypto/bytes";
import { HpkeError, open as hpkeOpen, seal, type Ephemeral } from "../crypto/hpke";
import { type OutboxRecord, type OutboxState, deleteOutboxRecord, listOutbox, readOutboxRecord, writeOutboxRecord } from "../keystore/idb";
import { domainOutboxInfo, outboxAad } from "../spec/inbox";

export type { OutboxRecord, OutboxState } from "../keystore/idb";

/** How long a processed entry waits for its result before "Send again" and "Dismiss" are offered. */
export const processedPatienceMs = 24 * 60 * 60 * 1000;

/** What can happen to a record. The caller says what it learned; the table below judges it. */
export type OutboxEvent =
  /** The server accepted the item (POST 200), or the reconcile lists a queued item: queued becomes sent. */
  | { type: "accepted" }
  /** The server refused it for good (409 item_conflict, 413, 415, 422 invalid_item), with its error code. */
  | { type: "refused"; code: string }
  /** The reconcile no longer lists a sent item and there is no result yet. */
  | { type: "gone" }
  /** "Withdraw" (the item was deleted on the server, best effort). */
  | { type: "withdraw" }
  /** "Send again": the same bytes, posted again. */
  | { type: "resend" }
  /** A result from the phone's snapshot (mirror.md section 9). */
  | { type: "result"; outcome: "applied" | "declined" | "invalid" | "conflicted"; reason?: string }
  /** "Dismiss": forget the entry (also what "Edit" does to the old record once the new one exists). */
  | { type: "dismiss" };

export type OutboxEventType = OutboxEvent["type"];

/** The result of a transition: a record to store, or the order to delete it. */
export type Transition = { kind: "update"; record: OutboxRecord } | { kind: "delete" };

/** A transition the table does not allow. */
export class OutboxTransitionError extends Error {
  override name = "OutboxTransitionError";
}

export const outboxStates: readonly OutboxState[] = ["queued", "sent", "processed", "withdrawn", "declined", "invalid", "failed", "conflicted"];

/** A result applies while the entry has no result yet. Even a withdrawn one: the phone may have fetched it first (W13). */
const awaitingResult: readonly OutboxState[] = ["queued", "sent", "processed", "withdrawn"];

/**
 * The states each event may start from. Every pair not listed is refused. "processed" needs
 * processedPatienceMs to pass before resend and dismiss, which transition checks.
 */
export const allowedFrom: Readonly<Record<OutboxEventType, readonly OutboxState[]>> = {
  accepted: ["queued"],
  refused: ["queued"],
  gone: ["sent"],
  withdraw: ["queued", "sent"],
  resend: ["processed"],
  result: awaitingResult,
  dismiss: ["processed", "withdrawn", "declined", "invalid", "failed", "conflicted"],
};

function moved(record: OutboxRecord, state: OutboxState, reason: string | null, nowMs: number): Transition {
  return { kind: "update", record: { ...record, state, reason, updatedAtMs: nowMs } };
}

/**
 * Applies an event to a record at time nowMs. It never mutates the record. A disallowed pair, or
 * resend or dismiss of a processed entry before processedPatienceMs, throws OutboxTransitionError.
 */
export function transition(record: OutboxRecord, event: OutboxEvent, nowMs: number): Transition {
  if (!allowedFrom[event.type].includes(record.state)) {
    throw new OutboxTransitionError(`${event.type} is not allowed on a ${record.state} entry`);
  }
  if (record.state === "processed" && (event.type === "resend" || event.type === "dismiss") && nowMs - record.updatedAtMs < processedPatienceMs) {
    throw new OutboxTransitionError(`${event.type} of a processed entry waits ${processedPatienceMs} ms`);
  }
  switch (event.type) {
    case "accepted":
      return moved(record, "sent", null, nowMs);
    case "refused":
      return moved(record, "failed", event.code, nowMs);
    case "gone":
      return moved(record, "processed", null, nowMs);
    case "withdraw":
      return moved(record, "withdrawn", null, nowMs);
    case "resend":
      return moved(record, "queued", null, nowMs);
    case "dismiss":
      return { kind: "delete" };
    case "result":
      if (event.outcome === "applied") {
        return { kind: "delete" };
      }
      if (event.outcome === "conflicted") {
        return moved(record, "conflicted", null, nowMs);
      }
      if (event.outcome === "invalid") {
        return moved(record, "invalid", event.reason ?? "", nowMs);
      }

      return moved(record, "declined", null, nowMs);
  }
}

// ---- The sealed local copy ----

/** The proposal sealed to the browser's own recipient key (web-pair.md part 3). */
export async function sealLocalCopy(
  recipientPublicKey: Bytes,
  itemId: string,
  installationId: string,
  proposal: Bytes,
  ephemeral?: Ephemeral,
): Promise<OutboxRecord["local"]> {
  const sealed = await seal(recipientPublicKey, utf8(domainOutboxInfo), outboxAad(itemId, installationId), proposal, ephemeral);

  return { enc: sealed.enc, ciphertext: sealed.ciphertext };
}

/** Why a local copy did not open: a wrong key, or a copy moved to another item or installation. */
export class LocalCopyError extends Error {
  override name = "LocalCopyError";
}

/**
 * Opens a local copy with the recipient key the worker unwrapped after unlock. Only the worker holds
 * that key, so a locked browser cannot show the entries' contents.
 */
export async function openLocalCopy(
  recipientKey: CryptoKey,
  recipientPublicKey: Bytes,
  record: Pick<OutboxRecord, "itemId" | "local">,
  installationId: string,
): Promise<Bytes> {
  try {
    return await hpkeOpen(
      recipientKey,
      recipientPublicKey,
      record.local.enc,
      utf8(domainOutboxInfo),
      outboxAad(record.itemId, installationId),
      record.local.ciphertext,
    );
  } catch (error) {
    if (error instanceof HpkeError) {
      throw new LocalCopyError("the local copy does not open", { cause: error });
    }
    throw error;
  }
}

// ---- The store ----

/** Where records live. IndexedDB in the worker; a map in a test. */
export interface OutboxStore {
  list(): Promise<OutboxRecord[]>;
  get(itemId: string): Promise<OutboxRecord | undefined>;
  put(record: OutboxRecord): Promise<void>;
  delete(itemId: string): Promise<void>;
}

/** The IndexedDB `outbox` store (keystore/idb.ts). */
export const idbOutbox: OutboxStore = {
  list: listOutbox,
  get: readOutboxRecord,
  put: writeOutboxRecord,
  delete: deleteOutboxRecord,
};

/** Stores a transition's result: an update is written, a delete removes the record. */
export async function applyTransition(store: OutboxStore, record: OutboxRecord, change: Transition): Promise<OutboxRecord | undefined> {
  if (change.kind === "delete") {
    await store.delete(record.itemId);

    return undefined;
  }
  await store.put(change.record);

  return change.record;
}
