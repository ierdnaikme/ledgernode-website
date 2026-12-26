// Keeping the mirror current (Phase 1 plan M21, spec/envelope.md and api.md): after unlock the
// worker opens the cached envelope, then fetches the latest one with If-None-Match, ingests it and
// caches it with its version and language; every snapshot.published notice fetches again. The
// highest version seen is stored once envelope step 5 has passed, whatever fails later, so a
// server can never roll this browser back.

import { signal } from "@preact/signals";
import { setLanguage } from "../i18n/current";
import type { MirrorRecord, PairedDevice } from "../keystore/idb";
import { readMirror, writeMirror } from "../keystore/idb";
import { MirrorError, type MirrorClient } from "../mirror/client";
import type { IngestedMirror, IngestResult } from "../mirror/open";
import type { SpecCode } from "../spec/errors";
import type { Inbox } from "../spec/mirror";
import { ApiError, NetworkError, type ApiClient } from "./api";
import type { InboxClient } from "../inbox/client";
import { type EventStream, openEvents } from "./events";

/** What the loaded mirror is, for the sync line, the data panel and the views. */
export interface Loaded {
  version: number;
  createdAtMs: number;
  minor: number;
  interfaceLanguage: string;
  baseCurrency: string;
  rowCounts: Record<string, number>;
  mismatches: IngestedMirror["mismatches"];
  envelopeLength: number;
  contentLength: number;
  timings: Record<string, number>;
  /** What the phone accepts from this website (mirror 1.2's inbox.accepts); empty under 1.0 and 1.1. */
  accepts: readonly string[];
  /** "cache" for the envelope opened from IndexedDB at unlock, "server" for one just fetched. */
  source: "cache" | "server";
}

export interface SyncState {
  /** Undefined until a mirror is loaded: the waiting screen. */
  loaded: Loaded | undefined;
  /** The last refused envelope's code, shown beside the data that stays visible. */
  error: SpecCode | undefined;
  /** The server could not be reached on the last attempt. */
  offline: boolean;
}

/**
 * Bumped after every ingest that loaded a new mirror, so the views query again (a data-revision
 * signal). The views read it; nothing else should.
 */
export const dataRevision = signal(0);

export interface SyncOptions {
  api: ApiClient;
  client: MirrorClient;
  device: PairedDevice;
  /** Unsealed bearer token held in memory while unlocked (falls back to legacy device.token in tests). */
  token?: string;
  onState: (state: SyncState) => void;
  /** An erase trigger arrived on the event stream. */
  onErase: () => void;
  /** The outbox follower: after each snapshot it applies results and reconciles with the server. */
  inbox?: InboxClient;
}

export class Sync {
  readonly #api: ApiClient;
  readonly #client: MirrorClient;
  readonly #device: PairedDevice;
  readonly #token: string;
  readonly #onState: (state: SyncState) => void;
  readonly #onErase: () => void;
  readonly #inbox: InboxClient | undefined;
  #state: SyncState = { loaded: undefined, error: undefined, offline: false };
  #record: MirrorRecord | undefined;
  /** The highest version seen, including envelopes that failed after step 5. */
  #highest = 0;
  #events: EventStream | undefined;
  #stopped = false;
  /** One fetch at a time; a notice during a fetch asks for one more afterwards. */
  #fetching: Promise<void> | undefined;
  #again = false;

  constructor(options: SyncOptions) {
    this.#api = options.api;
    this.#client = options.client;
    this.#device = options.device;
    const token = options.token ?? options.device.token;
    if (token === undefined) {
      throw new Error("missing bearer token for sync");
    }
    this.#token = token;
    this.#onState = options.onState;
    this.#onErase = options.onErase;
    this.#inbox = options.inbox;
  }

  get state(): SyncState {
    return this.#state;
  }

  #set(patch: Partial<SyncState>): void {
    this.#state = { ...this.#state, ...patch };
    if (!this.#stopped) {
      this.#onState(this.#state);
    }
  }

  /** Installs the session, opens the cached envelope, then follows the server. */
  async start(): Promise<void> {
    await this.#client.installPairedSession(
      { installationId: this.#device.installationId, phoneSigningPublicKey: this.#device.phoneSigningPublicKey },
      this.#device.deviceId,
    );
    this.#record = await readMirror();
    this.#highest = this.#record?.highestVersion ?? 0;
    if (this.#record !== undefined && this.#record.envelope.byteLength > 0 && this.#record.envelopeVersion > 0) {
      // This browser validated the cached envelope when it stored it, so it opens it against its
      // own version: a later version that failed after step 5 must not make the cache a rollback.
      try {
        const result = await this.#client.ingest(this.#record.envelope, { highestVersion: this.#record.envelopeVersion });
        this.#loaded(result, "cache");
      } catch {
        // A cache that no longer opens is simply replaced by the next fetch.
      }
    }
    if (this.#stopped) {
      return;
    }
    this.#events = openEvents(this.#api, this.#token, {
      onOpen: () => {
        this.refresh();
      },
      onSnapshotPublished: () => {
        this.refresh();
      },
      onErase: () => {
        this.#onErase();
      },
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#inbox?.stop();
    this.#events?.close();
  }

  /** Fetches and ingests the latest envelope; calls during a fetch coalesce into one more. */
  refresh(): void {
    if (this.#fetching !== undefined) {
      this.#again = true;

      return;
    }
    this.#fetching = (async () => {
      do {
        this.#again = false;
        const inbox = await this.#fetchOnce();
        await this.#followInbox(inbox);
      } while (this.#again && !this.#stopped);
    })().finally(() => {
      this.#fetching = undefined;
    });
  }

  /**
   * After a fetch (a new snapshot, a 304 or a failure), applies the snapshot's results and
   * reconciles the outbox with the server: this runs after unlock, after each ingest and after each
   * reconnect, because the event stream's (re)connect and each notice call refresh. A failure here
   * (offline) waits for the client's retry timer or the next fetch.
   */
  async #followInbox(inbox: Inbox | null): Promise<void> {
    if (this.#inbox === undefined || this.#stopped) {
      return;
    }
    try {
      await this.#inbox.afterIngest(inbox);
    } catch {
      // The InboxClient already acted on an erase code; any other failure retries later.
    }
  }

  /** Returns the inbox of the snapshot it ingested, or null when it ingested nothing new. */
  async #fetchOnce(): Promise<Inbox | null> {
    let envelope: Uint8Array<ArrayBuffer> | undefined;
    try {
      envelope = await this.#api.snapshot(this.#token, this.#state.loaded?.version);
    } catch (error) {
      if (error instanceof ApiError && error.code === "no_snapshot") {
        this.#set({ offline: false });
      } else if (error instanceof NetworkError || error instanceof ApiError) {
        this.#set({ offline: true });
      }

      return null;
    }
    this.#set({ offline: false });
    if (envelope === undefined || this.#stopped) {
      return null;
    }
    const stored = await readMirror();
    if (this.#stopped) {
      return null;
    }
    if (stored !== undefined) {
      if (stored.highestVersion > this.#highest) {
        this.#highest = stored.highestVersion;
      }
      if (this.#record === undefined || (stored.envelope.byteLength > 0 && stored.envelopeVersion >= this.#record.envelopeVersion)) {
        this.#record = { ...stored, highestVersion: this.#highest };
      } else {
        this.#record = { ...this.#record, highestVersion: this.#highest };
      }
    }
    const cached =
      this.#record !== undefined && this.#record.envelope.byteLength > 0 && this.#record.envelopeVersion === this.#highest
        ? this.#record.envelope
        : undefined;
    try {
      const result = await this.#client.ingest(envelope, { highestVersion: this.#highest, ...(cached === undefined ? {} : { cached }) });
      if (result.noOp) {
        return null;
      }
      const merged = await writeMirror({
        highestVersion: Math.max(this.#highest, result.highestVersion),
        envelope,
        envelopeVersion: result.version,
        createdAtMs: result.createdAtMs,
        interfaceLanguage: result.interfaceLanguage,
      });
      this.#record = merged;
      this.#highest = merged.highestVersion;
      this.#loaded(result, "server");

      return result.inbox;
    } catch (error) {
      if (!(error instanceof MirrorError)) {
        throw error;
      }
      if (error.highestVersion !== undefined && error.highestVersion > this.#highest) {
        this.#highest = error.highestVersion;
        const base: MirrorRecord = this.#record ?? {
          highestVersion: this.#highest,
          envelope: new Uint8Array(0),
          envelopeVersion: 0,
          createdAtMs: 0,
          interfaceLanguage: "",
        };
        const merged = await writeMirror({ ...base, highestVersion: this.#highest });
        this.#record = merged;
        this.#highest = merged.highestVersion;
      }
      // The data already shown stays visible; the refusal is shown beside it.
      this.#set({ error: error.code });

      return null;
    }
  }

  #loaded(result: IngestResult, source: Loaded["source"]): void {
    if (result.noOp) {
      return;
    }
    setLanguage(result.interfaceLanguage);
    this.#set({
      error: undefined,
      loaded: {
        version: result.version,
        createdAtMs: result.createdAtMs,
        minor: result.minor,
        interfaceLanguage: result.interfaceLanguage,
        baseCurrency: result.baseCurrency,
        rowCounts: result.rowCounts,
        mismatches: result.mismatches,
        envelopeLength: result.envelopeLength,
        contentLength: result.contentLength,
        timings: result.timings,
        accepts: result.inbox?.accepts ?? [],
        source,
      },
    });
    dataRevision.value++;
  }
}
