// A file dropped on the website, in the worker (spec/inbox.md 7.6): the size refused before the file
// is read, the type decided by the file and never by the type the browser reports (trap 25), the
// name normalized, the body sealed with a fresh key and nonce and uploaded with progress. Only after
// the server's 200 does the caller store and post the item (sync.ts). Nothing of the file is kept:
// the body is only on the server, and the key travels on in the proposal. No window, no document.

import { type Bytes, utf8 } from "../crypto/bytes";
import { ApiError, NetworkError, eraseCodes } from "../net/api";
import { type FileMediaType, type FileProposal, maxFileName, maxFileSize } from "../spec/file";
import { parseJson } from "../spec/json";
import { validText } from "../spec/proposal";
import { sealFile } from "./body";

/** Why a drop was refused or did not reach the server. The UI says each in words. */
export type FileDropCode = "empty" | "too_large" | "not_supported" | "inbox_full" | "upload_failed";

export class FileDropError extends Error {
  override name = "FileDropError";
  readonly code: FileDropCode;

  constructor(code: FileDropCode, detail: string) {
    super(detail);
    this.code = code;
  }
}

const pdfMagic = utf8("%PDF-");
const csvName = /\.(csv|txt)$/i;

/**
 * The type of a file from its first bytes and its name (inbox.md 7.6): `%PDF-` first is a PDF,
 * whatever the name; any other file named .csv or .txt is a CSV file, whatever its text encoding
 * (the phone reads it as UTF-8 or Latin-1). Anything else is null.
 */
export function decideMediaType(head: Uint8Array, name: string): FileMediaType | null {
  if (head.length >= pdfMagic.length && pdfMagic.every((byte, i) => head[i] === byte)) {
    return "application/pdf";
  }

  return csvName.test(name) ? "text/csv" : null;
}

/** The name to send: the file's own, in NFC; file.pdf or file.csv when that still breaks a text rule. */
export function nameToSend(name: string, mediaType: FileMediaType): string {
  const normalized = name.normalize("NFC");
  if (validText(normalized, maxFileName)) {
    return normalized;
  }

  return mediaType === "application/pdf" ? "file.pdf" : "file.csv";
}

/** Uploads a body under its item ID (PUT /v1/inbox/{id}/file), reporting progress. Rejects with ApiError or NetworkError. */
export type FileUploader = (itemId: string, body: Bytes, onProgress: (loaded: number, total: number) => void) => Promise<void>;

export interface DroppedFile {
  /** The item ID the body was stored under: the item must use it. */
  itemId: string;
  file: FileProposal;
}

/**
 * Checks, reads, seals and uploads one dropped file, in the order of inbox.md 7.6. It rejects with a
 * FileDropError, or with the ApiError of an erase code (the browser is no longer paired). itemId is
 * fixed only in tests.
 */
export async function prepareFileDrop(
  input: { file: Blob; name: string; installationId: string; itemId?: string },
  upload: FileUploader,
  onProgress: (loaded: number, total: number) => void,
): Promise<DroppedFile> {
  const { file, name } = input;
  if (file.size === 0) {
    throw new FileDropError("empty", "the file is empty");
  }
  if (file.size > maxFileSize) {
    throw new FileDropError("too_large", "the file is over 16 MiB");
  }
  const mediaType = decideMediaType(new Uint8Array(await file.slice(0, pdfMagic.length).arrayBuffer()), name);
  if (mediaType === null) {
    throw new FileDropError("not_supported", "neither a PDF nor a CSV file");
  }
  const plaintext = new Uint8Array(await file.arrayBuffer());
  const itemId = input.itemId ?? crypto.randomUUID();
  const sealed = await sealFile(plaintext, itemId, input.installationId);
  try {
    await upload(itemId, sealed.body, onProgress);
  } catch (error) {
    if (error instanceof ApiError && eraseCodes.has(error.code)) {
      throw error;
    }
    if (error instanceof ApiError && error.code === "inbox_full") {
      throw new FileDropError("inbox_full", "the server holds as many files as it takes");
    }
    if (error instanceof ApiError || error instanceof NetworkError) {
      throw new FileDropError("upload_failed", error.message);
    }
    throw error;
  }

  return {
    itemId,
    file: { body_sha256: sealed.bodySha256, key: sealed.key, media_type: mediaType, name: nameToSend(name, mediaType), nonce: sealed.nonce, size: sealed.size },
  };
}

/** The error code of an API error body, or undefined when the body is not one. */
function errorCode(text: string): string | undefined {
  try {
    const value = parseJson(text, "reject").value;
    const code = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { error?: unknown }).error : undefined;

    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The FileUploader over XMLHttpRequest, which reports upload progress where fetch does not. Same
 * origin, the bearer token in the Authorization header, no cookies.
 */
export function xhrUploader(token: string): FileUploader {
  return (itemId, body, onProgress) =>
    new Promise<void>((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open("PUT", `/v1/inbox/${itemId}/file`);
      request.setRequestHeader("Authorization", `Bearer ${token}`);
      request.setRequestHeader("Content-Type", "application/octet-stream");
      request.upload.onprogress = (event) => {
        onProgress(event.loaded, event.lengthComputable ? event.total : body.length);
      };
      request.onload = () => {
        if (request.status === 200) {
          onProgress(body.length, body.length);
          resolve();

          return;
        }
        const code = errorCode(request.responseText);
        reject(code === undefined ? new NetworkError(`HTTP ${String(request.status)} without an API error body`) : new ApiError(request.status, code));
      };
      request.onerror = () => {
        reject(new NetworkError("the upload did not reach the server"));
      };
      request.onabort = request.onerror;
      request.ontimeout = request.onerror;
      request.send(body);
    });
}
