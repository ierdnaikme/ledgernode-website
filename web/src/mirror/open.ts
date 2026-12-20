// The worker pipeline that turns an envelope into a loaded mirror: envelope steps 1 to 10
// (spec/envelope.ts), content validation (step 11, spec/mirror.ts), the SQLite load (load.ts) and
// the anchors (anchors.ts), timing every step. It also holds the worker's message types and the
// handler for them, so web/src/worker.ts only has to route. No window, no document.

import type { Response } from "../db/protocol";
import { unknownId } from "../db/protocol";
import { type Bytes } from "../crypto/bytes";
import { type Header, type Pins, type Self, type StepName, openEnvelope } from "../spec/envelope";
import { SpecError } from "../spec/errors";
import { type Inbox, parseMirror, supportedMinor } from "../spec/mirror";
import { type AnchorMismatch, type AnchorQueries, checkAnchors } from "./anchors";
import { type LoadTarget, loadMirror } from "./load";

// ---- Messages (client.ts sends them, the worker answers) ----

/**
 * What the worker needs to open envelopes as one paired browser. THIS IS THE M19 SEAM: until the
 * keystore exists, tests install the vector keys through it, and M19 installs the keys it unwraps
 * from IndexedDB through the same message. The worker never receives raw private key bytes: the
 * recipient key is a non-extractable CryptoKey (posted by structured clone), and the worker refuses
 * an extractable one.
 */
export interface Session {
  pins: Pins;
  /** This browser's device ID, which must match a recipient entry along with the key ID. */
  deviceId: string;
  /** The recipient private key: usable for deriveBits, never extractable. */
  recipientKey: CryptoKey;
  /** Its 65-byte public key, which a non-extractable key cannot give back. */
  recipientPublicKey: Bytes;
  /**
   * The highest mirror schema minor to read. Leave it out: the default is the build's own
   * (supportedMinor). Tests set it to play an older reader, as the vectors' `supported_minor` does.
   */
  readerMinor?: number;
}

/**
 * What the browser remembers between envelopes. M9 passes it in with each request; M21 reads it
 * from IndexedDB's `mirror` record (highestVersion, envelope) before calling and writes back the
 * highestVersion the response or the failure reports.
 */
export interface IngestState {
  highestVersion: number;
  /** The cached envelope of the highest version, if any. */
  cached?: Bytes | undefined;
}

export interface InstallSessionRequest {
  readonly id: number;
  readonly type: "installSession";
  readonly session: Session;
}

export interface IngestRequest {
  readonly id: number;
  readonly type: "ingest";
  readonly envelope: Bytes;
  readonly state: IngestState;
}

/** Milliseconds per step. Keys: the envelope steps, then validate, load, anchors and total. */
export type Timings = Record<string, number>;

export interface IngestedMirror {
  noOp: false;
  version: number;
  createdAtMs: number;
  /** The envelope's mirror_schema_minor. */
  minor: number;
  interfaceLanguage: string;
  baseCurrency: string;
  rowCounts: Record<string, number>;
  mismatches: AnchorMismatch[];
  /** The envelope's size and its content's inflated size, in bytes, for the data panel. */
  envelopeLength: number;
  contentLength: number;
  /** The highest version seen, to store: the envelope's own. */
  highestVersion: number;
  /** The 1.2 inbox: what the phone accepts and what it decided. Null under 1.0 and 1.1. */
  inbox: Inbox | null;
  timings: Timings;
}

/** The envelope is byte-identical to the cached one: nothing was decrypted or loaded. */
export interface IngestedNoOp {
  noOp: true;
  version: number;
  createdAtMs: number;
  minor: number;
  highestVersion: number;
  timings: Timings;
}

export type IngestResult = IngestedMirror | IngestedNoOp;

export type InstallSessionResponse = { readonly id: number; readonly ok: true; readonly type: "installSession" };
export type IngestResponse = { readonly id: number; readonly ok: true; readonly type: "ingest" } & IngestResult;

// ---- The pipeline ----

/** The database handle the pipeline needs: the engine in the worker, a DbClient in a test. */
export interface MirrorDb extends LoadTarget, AnchorQueries {
  /** Opens an empty replacement database; load and query go to it until commit or discard. */
  stage(): Promise<void>;
  /** Swaps the staged database in and closes the old one. */
  commit(): Promise<void>;
  /** Closes the staged database and keeps the old one. Safe to call when nothing is staged. */
  discard(): Promise<void>;
}

/**
 * A failed ingest. highestVersion is set once step 5 has passed, whatever fails later: the caller
 * stores it (envelope.md section 7). It is undefined for a failure before step 5.
 */
export class IngestFailure extends Error {
  override name = "IngestFailure";
  readonly error: SpecError;
  readonly highestVersion: number | undefined;

  constructor(error: SpecError, highestVersion: number | undefined) {
    super(error.message, { cause: error });
    this.error = error;
    this.highestVersion = highestVersion;
  }
}

function highestAfter(header: Header | undefined, state: IngestState): number | undefined {
  return header === undefined ? undefined : Math.max(state.highestVersion, header.version);
}

/**
 * Opens one envelope: steps 1 to 10, content validation, reset and load of the database, and the
 * anchors. A noOp envelope touches nothing. Any failure is an IngestFailure carrying the
 * SpecError. The new mirror is loaded into a staged database and swapped in only after the load and
 * the anchors have succeeded, so a failed ingest, at any step, leaves the previous mirror in place.
 * The worker serves one message at a time, so no query against the old database can run between the
 * stage and the swap, and none is cut off by it.
 */
export async function ingest(db: MirrorDb, session: Session, envelope: Bytes, state: IngestState): Promise<IngestResult> {
  const timings: Timings = {};
  const started = performance.now();
  const time = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
    const begin = performance.now();
    try {
      return await run();
    } finally {
      timings[`${name}Ms`] = performance.now() - begin;
    }
  };
  const self: Self = { deviceId: session.deviceId, recipientKey: session.recipientKey, recipientPublicKey: session.recipientPublicKey };

  const opened = await openEnvelope(envelope, session.pins, self, state, (step: StepName, run) => time(step, run));
  if (!opened.ok) {
    throw new IngestFailure(opened.error, highestAfter(opened.header, state));
  }
  const header = opened.header;
  const highestVersion = header.version;
  if (opened.noOp) {
    timings.totalMs = performance.now() - started;

    return {
      noOp: true,
      version: header.version,
      createdAtMs: header.createdAtMs,
      minor: header.schemaMinor,
      highestVersion,
      timings,
    };
  }

  try {
    const content = await time("validate", () => parseMirror(opened.content, header.schemaMinor, session.readerMinor ?? supportedMinor));
    let mismatches: AnchorMismatch[];
    try {
      await time("load", async () => {
        await db.stage();
        await loadMirror(db, content);
      });
      mismatches = await time("anchors", () => checkAnchors(db, content.anchors));
      await time("commit", () => db.commit());
    } catch (error) {
      await db.discard();
      throw error;
    }
    const rowCounts: Record<string, number> = {};
    for (const [table, rows] of Object.entries(content.tables)) {
      rowCounts[table] = rows.length;
    }
    timings.totalMs = performance.now() - started;

    return {
      noOp: false,
      version: header.version,
      createdAtMs: header.createdAtMs,
      minor: header.schemaMinor,
      interfaceLanguage: content.interfaceLanguage,
      baseCurrency: content.baseCurrency,
      rowCounts,
      mismatches,
      envelopeLength: envelope.length,
      contentLength: header.contentLength,
      highestVersion,
      inbox: content.inbox,
      timings,
    };
  } catch (error) {
    if (error instanceof SpecError) {
      throw new IngestFailure(error, highestVersion);
    }
    throw error;
  }
}

// ---- The worker's handler ----

function validSession(value: unknown): value is Session {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const s = value as Partial<Session>;

  return (
    typeof s.deviceId === "string" &&
    typeof s.pins?.installationId === "string" &&
    s.pins.phoneSigningPublicKey instanceof Uint8Array &&
    s.recipientPublicKey instanceof Uint8Array &&
    s.recipientKey instanceof CryptoKey &&
    (s.readerMinor === undefined || Number.isInteger(s.readerMinor))
  );
}

export interface MirrorHandler {
  /** Handles an installSession or ingest message; undefined for any other message. */
  handle(message: unknown): Promise<Response | InstallSessionResponse | IngestResponse> | undefined;
}

/** The mirror half of the worker. The session lives in the worker's memory until it is terminated. */
export function createMirrorHandler(db: MirrorDb): MirrorHandler {
  let session: Session | undefined;

  return {
    handle(message) {
      if (typeof message !== "object" || message === null) {
        return undefined;
      }
      const request = message as { id?: unknown; type?: unknown; session?: unknown; envelope?: unknown; state?: Partial<IngestState> };
      if (request.type !== "installSession" && request.type !== "ingest") {
        return undefined;
      }
      const id = typeof request.id === "number" ? request.id : unknownId;

      return (async () => {
        try {
          if (typeof request.id !== "number") {
            throw new Error("malformed message: id must be a number");
          }
          if (request.type === "installSession") {
            const candidate = request.session;
            if (!validSession(candidate)) {
              throw new Error("malformed installSession: want pins, deviceId, recipientPublicKey and a recipientKey");
            }
            if (candidate.recipientKey.extractable || candidate.recipientKey.type !== "private") {
              throw new Error("the recipient key must be a non-extractable private key");
            }
            session = candidate;

            return { id, ok: true, type: "installSession" } as const;
          }
          if (session === undefined) {
            throw new Error("no session: install one before ingest");
          }
          const { envelope, state } = request;
          const plain = (value: unknown): value is Bytes => value instanceof Uint8Array && value.buffer instanceof ArrayBuffer;
          if (!plain(envelope) || typeof state?.highestVersion !== "number" || (state.cached !== undefined && !plain(state.cached))) {
            throw new Error("malformed ingest: want an envelope and a state");
          }
          const result = await ingest(db, session, envelope, { highestVersion: state.highestVersion, cached: state.cached });

          return { id, ok: true, type: "ingest", ...result } as const;
        } catch (error) {
          return failure(id, error);
        }
      })();
    },
  };
}

function failure(id: number, error: unknown): Response {
  if (error instanceof IngestFailure) {
    const location = error.error.location;

    return {
      id,
      ok: false,
      error: {
        message: error.error.message,
        code: error.error.code,
        details: {
          ...(error.highestVersion === undefined ? {} : { highestVersion: error.highestVersion }),
          ...(location === undefined ? {} : { table: location.table, row: location.row }),
        },
      },
    };
  }

  return { id, ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
}
