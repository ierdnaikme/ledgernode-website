// The UI's side of the outbox: the requests the entry form and the waiting section send to the
// worker (propose, list, withdraw, edit, resend, dismiss), and the follow-up that net/sync.ts runs
// after each ingest (apply the results, reconcile with the server, retry later if needed). The
// signing key and the local copies stay in the worker: only entries without bytes cross over, and
// opening a copy needs the keys the worker holds after unlock. No window, no document.

import { signal } from "@preact/signals";
import { DbError } from "../db/client";
import type { MirrorClient } from "../mirror/client";
import { eraseCodes } from "../net/api";
import { reconnectDelaysMs } from "../net/events";
import type { Inbox } from "../spec/mirror";
import type { ChangeProposal } from "../spec/changes";
import type { Proposal } from "../spec/proposal";
import type { PendingChange, PendingKind } from "./pending";
import type { OutboxState } from "./outbox";
import type { Entry, ImportedFile, Status } from "./sync";

export type { Entry, ImportedFile, Status } from "./sync";

/** A progress notice of a request: a file's upload. */
export type Notice = { readonly type: string; readonly [key: string]: unknown };

/** What a worker request resolves to: a function from message to ok response. MirrorClient.request is one. */
export type Transport = <R extends { readonly type: string }>(
  request: { readonly type: string; readonly [key: string]: unknown },
  onNotice?: (notice: Notice) => void,
) => Promise<R>;

export interface InboxClientOptions {
  /** The browser is no longer paired (the worker saw unknown_device or device_revoked): erase. */
  onErase: (code: string) => void;
  /** One or more previously withdrawn entries were fetched before withdrawal and applied on the phone. */
  onLateApplied?: (count: number) => void;
  /** Resolves after ms. Replaces setTimeout in a test. */
  sleep?: (ms: number) => Promise<void>;
}

const idle: Status = { full: false, retry: false };

/** What inbox.list answers. */
type Listed = { entries: Entry[]; pending?: PendingChange[]; imported?: ImportedFile[] };

export class InboxClient {
  readonly #send: Transport;
  readonly #onErase: (code: string) => void;
  readonly #onLateApplied: ((count: number) => void) | undefined;
  readonly #sleep: (ms: number) => Promise<void>;
  #attempt = 0;
  #timer: { cancelled: boolean } | undefined;
  #stopped = false;

  /** The last status the worker reported, for the waiting section's line. */
  readonly status = signal<Status>(idle);
  /** Every outbox entry, oldest first, as of the last change; undefined until the first list. */
  readonly entries = signal<readonly Entry[] | undefined>(undefined);
  /** The waiting changes by transaction and kind (E11), as of the last list. */
  readonly pending = signal<readonly PendingChange[]>([]);
  /** Files the phone imported since the outbox opened, newest first: memory only, for a short-lived row. */
  readonly imported = signal<readonly ImportedFile[]>([]);

  constructor(transport: Transport | MirrorClient, options: InboxClientOptions) {
    this.#send = typeof transport === "function" ? transport : (request, onNotice) => transport.request(request, onNotice);
    this.#onErase = options.onErase;
    this.#onLateApplied = options.onLateApplied;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async #call<R extends object>(type: string, data: Record<string, unknown> = {}, onNotice?: (notice: Notice) => void): Promise<R & { status?: Status }> {
    try {
      const response = await this.#send<{ readonly type: string } & R & { status?: Status }>({ type, ...data }, onNotice);
      if (response.status !== undefined) {
        this.status.value = response.status;
      }
      if (type === "inbox.list") {
        this.#listed(response as unknown as Listed);
      } else {
        // Every other request may change the records: list them again for the waiting section.
        void this.#send<{ readonly type: string } & Listed>({ type: "inbox.list" }).then(
          (listed) => {
            this.#listed(listed);
          },
          () => undefined,
        );
      }

      return response;
    } catch (error) {
      if (error instanceof DbError && error.code !== undefined && eraseCodes.has(error.code)) {
        this.#onErase(error.code);
      }
      throw error;
    }
  }

  #listed(listed: Listed): void {
    this.entries.value = listed.entries;
    this.pending.value = listed.pending ?? [];
    this.imported.value = listed.imported ?? [];
  }

  /** The waiting change of this kind for this transaction, if any (E11). */
  pendingFor(transactionId: string, kind: PendingKind): PendingChange | undefined {
    return this.pending.value.find((p) => p.transactionId === transactionId && p.kind === kind);
  }

  /**
   * Builds, signs, stores and posts an entry: a create, or an update, deletion or review answer.
   * replaces is the entry being corrected ("Edit"). A second waiting change of the same kind for the
   * same transaction rejects with code change_waiting.
   */
  async propose(proposal: Proposal | ChangeProposal, replaces?: string): Promise<Entry> {
    const { entry } = await this.#call<{ entry: Entry }>("inbox.propose", { proposal, ...(replaces === undefined ? {} : { replaces }) });
    this.#scheduleRetry(this.status.value);

    return entry;
  }

  /**
   * Sends a dropped file (inbox.md 7.6): the worker checks its size and type, seals and uploads its
   * body with progress, and only then stores and posts the item. A refusal rejects with a DbError
   * whose code is a FileDropError code (empty, too_large, not_supported, inbox_full, upload_failed).
   */
  async dropFile(file: File, onProgress?: (loaded: number, total: number) => void): Promise<Entry> {
    const { entry } = await this.#call<{ entry: Entry }>("inbox.dropFile", { file, name: file.name }, (notice) => {
      if (notice.type === "inbox.progress" && typeof notice["loaded"] === "number" && typeof notice["total"] === "number") {
        onProgress?.(notice["loaded"], notice["total"]);
      }
    });
    this.#scheduleRetry(this.status.value);

    return entry;
  }

  async list(): Promise<Entry[]> {
    return (await this.#call<{ entries: Entry[] }>("inbox.list")).entries;
  }

  /** "Withdraw". The entry's new state says whether it worked: withdrawn, or processed if the phone already took it. */
  async withdraw(itemId: string): Promise<Entry> {
    return (await this.#call<{ entry: Entry }>("inbox.withdraw", { itemId })).entry;
  }

  /** "Edit": withdraws if needed, and returns the proposal to prefill the form (null if it was too late). */
  async edit(itemId: string): Promise<{ state: OutboxState; proposal: Proposal | null; change: ChangeProposal | null }> {
    const { state, proposal, change } = await this.#call<{ state: OutboxState; proposal: Proposal | null; change: ChangeProposal | null }>(
      "inbox.edit",
      { itemId },
    );

    return { state, proposal, change };
  }

  /** "Send again". */
  async resend(itemId: string): Promise<Entry> {
    const { entry } = await this.#call<{ entry: Entry }>("inbox.resend", { itemId });
    this.#scheduleRetry(this.status.value);

    return entry;
  }

  async dismiss(itemId: string): Promise<void> {
    await this.#call("inbox.dismiss", { itemId });
  }

  /** "Dismiss" on an imported file's row. */
  async dismissImported(itemId: string): Promise<void> {
    await this.#call("inbox.dismissImported", { itemId });
  }

  /** Posts and settles what the server should hold (after unlock, an ingest or a reconnect). */
  async reconcile(reason: "ingest" | "retry"): Promise<Status> {
    await this.#call("inbox.reconcile", { reason });

    return this.status.value;
  }

  /**
   * What net/sync.ts runs after an ingest, a 304 or a reconnect: apply the snapshot's results (when
   * it has an inbox), reconcile, and if something could not be posted for a reason that may pass,
   * try again on the event stream's back-off (reconnectDelaysMs). An inbox_full entry waits for the
   * next call instead: it is not retried on the timer.
   */
  async afterIngest(inbox: Inbox | null): Promise<void> {
    if (this.#stopped) {
      return;
    }
    if (inbox !== null) {
      const { lateApplied } = await this.#call<{ lateApplied?: string[] }>("inbox.outcomes", { inbox });
      if (lateApplied !== undefined && lateApplied.length > 0) {
        this.#onLateApplied?.(lateApplied.length);
      }
    }
    await this.reconcile("ingest");
    this.#scheduleRetry(this.status.value);
  }

  #scheduleRetry(status: Status): void {
    if (this.#timer !== undefined) {
      this.#timer.cancelled = true;
      this.#timer = undefined;
    }
    if (!status.retry) {
      this.#attempt = 0;

      return;
    }
    const timer = { cancelled: false };
    this.#timer = timer;
    const delay = reconnectDelaysMs[Math.min(this.#attempt, reconnectDelaysMs.length - 1)]!;
    this.#attempt++;
    void this.#sleep(delay).then(async () => {
      if (timer.cancelled || this.#stopped) {
        return;
      }
      this.#timer = undefined;
      try {
        await this.reconcile("retry");
        this.#scheduleRetry(this.status.value);
      } catch {
        // A refusal (an erase code) was handled by #call; anything else waits for the next ingest.
      }
    });
  }

  /** Stops the retry timer (lock or erase). */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) {
      this.#timer.cancelled = true;
    }
  }
}
