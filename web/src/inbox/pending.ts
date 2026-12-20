// The index of waiting changes: for each transaction, which update,
// deletion and review answer this browser has waiting for the phone. The worker builds it after
// unlock by opening the local copies of the queued and sent records, and keeps it up to date on
// every transition (sync.ts wraps the store). The UI reads it through the list message. A record's
// kind is not stored: it comes from the local copy. No window, no document.

import type { ChangeProposal } from "../spec/changes";
import type { OutboxState } from "./outbox";

export type PendingKind = ChangeProposal["type"];

/** One waiting change: its item, the transaction it names and its kind. */
export interface PendingChange {
  itemId: string;
  transactionId: string;
  kind: PendingKind;
}

/** The states in which a change is waiting: the server holds it, or will once it is posted. */
export const waitingStates: readonly OutboxState[] = ["queued", "sent"];

/** propose refuses a second waiting change of the same kind for the same transaction. */
export class ChangeWaitingError extends Error {
  override name = "ChangeWaitingError";
  readonly code = "change_waiting";
}

export function transactionIdOf(change: ChangeProposal): string {
  switch (change.type) {
    case "update":
      return change.update.transaction_id;
    case "delete":
      return change.delete.transaction_id;
    case "review":
      return change.review.transaction_id;
  }
}

export function pendingOf(itemId: string, change: ChangeProposal): PendingChange {
  return { itemId, transactionId: transactionIdOf(change), kind: change.type };
}

export class PendingIndex {
  readonly #byItem = new Map<string, PendingChange>();

  set(change: PendingChange): void {
    this.#byItem.set(change.itemId, change);
  }

  drop(itemId: string): void {
    this.#byItem.delete(itemId);
  }

  clear(): void {
    this.#byItem.clear();
  }

  /** The waiting change of this kind for this transaction, if any. */
  find(transactionId: string, kind: PendingKind): PendingChange | undefined {
    for (const change of this.#byItem.values()) {
      if (change.transactionId === transactionId && change.kind === kind) {
        return change;
      }
    }

    return undefined;
  }

  /** Every waiting change, ordered by item ID. */
  list(): PendingChange[] {
    return [...this.#byItem.values()].sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  }
}
