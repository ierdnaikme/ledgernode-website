// Main-thread wrapper around the worker's mirror pipeline.
import type { Bytes } from "../crypto/bytes";
import { DbClient, DbError } from "../db/client";
import type { SpecCode } from "../spec/errors";
import type { EnrollInput, KeyInfo, KeyInfoResponse, KeystoreDoneResponse, SealedTokenResponse } from "../keystore/keystore";
import type { SealedToken } from "../keystore/idb";
import type { IngestResponse, IngestResult, IngestState, InstallSessionResponse, Session } from "./open";

/** A rejected envelope or mirror. `code` is the spec's stable error code. */
export class MirrorError extends Error {
  override name = "MirrorError";
  readonly code: SpecCode | undefined;
  /**
   * Set once envelope step 5 has passed, whatever failed later: the caller stores it as the highest
   * version seen (envelope.md section 7). Undefined for a failure before step 5.
   */
  readonly highestVersion: number | undefined;
  /** For mirror.constraint: the table and the zero-based row index. */
  readonly table: string | undefined;
  readonly row: number | undefined;

  constructor(error: DbError) {
    super(error.message, { cause: error });
    const details = error.details;
    this.code = error.code as SpecCode | undefined;
    this.highestVersion = typeof details?.["highestVersion"] === "number" ? details["highestVersion"] : undefined;
    this.table = typeof details?.["table"] === "string" ? details["table"] : undefined;
    this.row = typeof details?.["row"] === "number" ? details["row"] : undefined;
  }
}

export class MirrorClient extends DbClient {
  /**
   * Installs the keys and pins the worker opens envelopes with. This is the M19 seam: the keystore
   * will call it with the keys it unwraps. The recipient key must be a non-extractable CryptoKey.
   */
  async installSession(session: Session): Promise<void> {
    const response = await this.send<InstallSessionResponse>({ type: "installSession", session });
    if (response.type !== "installSession") {
      throw new Error(`unexpected ${String(response.type)} response to installSession`);
    }
  }

  /**
   * Opens an envelope in the worker (steps 1 to 10, validation, load, anchors) and resolves to what
   * the views need. state is what the browser remembers: the highest version seen and the cached
   * envelope of that version (M21 reads both from IndexedDB). Rejects with a MirrorError.
   */
  async ingest(envelope: Bytes, state: IngestState): Promise<IngestResult> {
    try {
      const response = await this.send<IngestResponse>({ type: "ingest", envelope, state });
      if (response.type !== "ingest") {
        throw new Error(`unexpected ${String(response.type)} response to ingest`);
      }
      const { id: _id, ok: _ok, type: _type, ...result } = response;

      return result;
    } catch (error) {
      throw error instanceof DbError && error.code !== undefined && /^[a-z_]+\.[a-z_]+$/.test(error.code) ? new MirrorError(error) : error;
    }
  }

  /**
   * Installs the session of a paired browser: the worker pairs the keys it unwrapped with these
   * pins and this device ID. The private key never crosses to the main thread.
   */
  async installPairedSession(pins: Session["pins"], deviceId: string): Promise<void> {
    const response = await this.send<InstallSessionResponse>({ type: "session.install", pins, deviceId });
    if (response.type !== "installSession") {
      throw new Error(`unexpected ${String(response.type)} response to session.install`);
    }
  }

  // ---- The key store (keystore/keystore.ts), which lives in the same worker ----

  /** Generates, wraps and stores the browser's keys; resolves to what "This browser" shows. */
  async enrollKeys(input: EnrollInput): Promise<KeyInfo> {
    return (await this.send<KeyInfoResponse>({ type: "keystore.enroll", input })).info;
  }

  /** Unwraps the stored keys with the posted wrapping key and opens any sealed bearer token. A wrong passkey rejects. */
  async unlockKeys(wrappingKey: CryptoKey): Promise<{ info: KeyInfo; token?: string }> {
    const response = await this.send<KeyInfoResponse>({ type: "keystore.unlock", wrappingKey });

    return response.token === undefined ? { info: response.info } : { info: response.info, token: response.token };
  }

  /** Seals the bearer token under the unlocked browser's recipient key and holds it in worker memory. */
  async sealToken(token: string, deviceId: string, installationId: string): Promise<SealedToken> {
    return (await this.send<SealedTokenResponse>({ type: "keystore.sealToken", token, deviceId, installationId })).sealedToken;
  }

  async keyInfo(): Promise<KeyInfo> {
    return (await this.send<KeyInfoResponse>({ type: "keystore.info" })).info;
  }

  /**
   * Sends a message the worker's other handlers answer (the inbox.* messages of inbox/client.ts) and
   * resolves to its ok response. A refusal rejects with a DbError whose code is the worker's.
   * onNotice receives the request's progress notices (a file's upload) until it settles.
   */
  request<R extends { readonly type: string }>(
    request: { readonly type: string; readonly [key: string]: unknown },
    onNotice?: (notice: { readonly type: string; readonly [key: string]: unknown }) => void,
  ): Promise<R> {
    return this.send<R>(request, [], onNotice);
  }

  /** Erases the whole local state (all IndexedDB stores) and forgets the keys. */
  async eraseAll(): Promise<void> {
    await this.send<KeystoreDoneResponse>({ type: "keystore.erase" });
  }
}
