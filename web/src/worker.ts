// The worker: an in-memory SQLite database behind the message protocol in db/protocol.ts, the
// mirror pipeline of mirror/open.ts (installSession and ingest), and the key store of
// keystore/keystore.ts (enroll, unlock, info, erase), whose unwrapped keys live only here, and the
// outbox of inbox/sync.ts, which signs and opens local copies with those keys. One queue
// serves every message in arrival order, so an ingest never interleaves with a query.
import { DbError } from "./db/client";
import { createEngine } from "./db/engine";
import { unknownId } from "./db/protocol";
import type { LoadStatement, OkResponse, Response, SqlParams } from "./db/protocol";
import { createInboxHandler } from "./inbox/sync";
import { createKeystoreHandler } from "./keystore/keystore";
import { createMirrorHandler } from "./mirror/open";
import type { MirrorDb } from "./mirror/open";

const engine = createEngine();

function unwrap(response: Response): OkResponse {
  if (!response.ok) {
    const { message, code, statementIndex, rowIndex, foreignKey, foreignKeys } = response.error;
    throw new DbError(message, code, {
      ...(statementIndex === undefined ? {} : { statementIndex }),
      ...(rowIndex === undefined ? {} : { rowIndex }),
      ...(foreignKey === undefined ? {} : { foreignKey }),
      ...(foreignKeys === undefined ? {} : { foreignKeys }),
    });
  }

  return response;
}

/** The engine seen as the database handle of the mirror pipeline (what DbClient is on the main thread). */
const db: MirrorDb = {
  async load(statements: readonly LoadStatement[]) {
    const ok = unwrap(await engine.handle({ id: 0, type: "load", statements }));

    return ok.type === "load" ? ok.changes : 0;
  },
  async query(sql: string, params?: SqlParams) {
    const ok = unwrap(await engine.handle({ id: 0, type: "query", sql, ...(params === undefined ? {} : { params }) }));

    return { rows: ok.type === "query" ? ok.rows : [] };
  },
  async stage() {
    unwrap(await engine.handle({ id: 0, type: "stage" }));
  },
  async commit() {
    unwrap(await engine.handle({ id: 0, type: "commit" }));
  },
  async discard() {
    unwrap(await engine.handle({ id: 0, type: "discard" }));
  },
};

const mirror = createMirrorHandler(db);
const keystore = createKeystoreHandler();
const inbox = createInboxHandler({ keys: () => keystore.keys(), token: () => keystore.token() });

/**
 * session.install hands the keys the key store unwrapped to the mirror pipeline, with the pins a
 * paired browser stored. The private key never leaves the worker: the main thread sends only the
 * pins and the device ID.
 */
function installPairedSession(message: unknown): Promise<unknown> | undefined {
  if (typeof message !== "object" || message === null || (message as { type?: unknown }).type !== "session.install") {
    return undefined;
  }
  const { id, pins, deviceId } = message as { id?: unknown; pins?: unknown; deviceId?: unknown };
  const keys = keystore.keys();
  if (keys === undefined) {
    return Promise.resolve({ id: typeof id === "number" ? id : unknownId, ok: false, error: { message: "locked: unlock before installing a session" } });
  }

  return mirror.handle({ id, type: "installSession", session: { pins, deviceId, recipientKey: keys.recipientKey, recipientPublicKey: keys.recipientPublicKey } });
}

let queue: Promise<unknown> = Promise.resolve();

/** Runs a step in the queue, after everything queued before it, and resolves to its result. */
function serialize<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run);
  queue = next.catch(() => undefined);

  return next;
}

self.onmessage = (event: MessageEvent<unknown>) => {
  const message = event.data;
  // A dropped file uploads beside the queue (inbox/sync.ts, drop); only storing its item is queued.
  const drop = inbox.drop(message, (notice) => {
    self.postMessage(notice);
  }, serialize);
  if (drop !== undefined) {
    void drop.then((response) => {
      self.postMessage(response);
    });

    return;
  }
  queue = queue
    .then((): Promise<unknown> => installPairedSession(message) ?? keystore.handle(message) ?? inbox.handle(message) ?? mirror.handle(message) ?? engine.handle(message))
    .then((response) => {
      self.postMessage(response);
    })
    // Keep the queue alive if posting fails (a DataCloneError, say): a rejected queue would
    // silently drop every later request.
    .catch((error: unknown) => {
      try {
        self.postMessage({ id: unknownId, ok: false, error: { message: `worker could not reply: ${String(error)}` } });
      } catch {
        // Nothing more can be reported.
      }
    });
};
