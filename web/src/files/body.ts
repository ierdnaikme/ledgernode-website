// The file body of inbox.md part 7.2 in WebCrypto: sealing a dropped file for its item with a fresh
// AES-256-GCM key and nonce, and the phone's six checks of part 7.3, which the vectors pin. The
// browser never opens a body in production; openFile is the reference the tests hold the vectors
// to. No window, no document: it runs in the worker.

import { type Bytes, concat, equalBytes, utf8 } from "../crypto/bytes";
import type { FileProposal } from "../spec/file";
import { maxFileSize } from "../spec/file";
import { validUuid } from "../spec/webpair";

export const fileMagic = "LNWEBFV1";
export const fileAadDomain = "LNWEB-FILE-AAD-v1";
const tagBytes = 16;
/** A body is the file plus the 8-byte magic and the 16-byte tag. */
export const fileOverhead = fileMagic.length + tagBytes;
export const minBodySize = 1 + fileOverhead;
export const maxBodySize = maxFileSize + fileOverhead;

/** The AAD of a body: domain || item_id (36 ASCII bytes) || installation_id (16 bytes). */
export function fileAad(itemId: string, installationId: string): Bytes {
  if (!validUuid(itemId) || !validUuid(installationId)) {
    throw new Error("fileAad: malformed ID");
  }
  const installation = new Uint8Array(16);
  const hex = installationId.replaceAll("-", "");
  for (let i = 0; i < 16; i++) {
    installation[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  return concat(utf8(fileAadDomain), utf8(itemId), installation);
}

/** A sealed body and the members its proposal carries. */
export interface SealedFile {
  body: Bytes;
  key: Bytes;
  nonce: Bytes;
  bodySha256: Bytes;
  size: number;
}

async function aesKey(key: Bytes, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, [usage]);
}

/**
 * Seals a file for its item. The key and the nonce are fresh random values for every file (inbox.md
 * 7.2: never reused, the same file sent again included); `fixed` is for known-answer tests only.
 * It checks the size, not the content: the caller decides the type from the file first.
 */
export async function sealFile(plaintext: Bytes, itemId: string, installationId: string, fixed?: { key: Bytes; nonce: Bytes }): Promise<SealedFile> {
  if (plaintext.length < 1 || plaintext.length > maxFileSize) {
    throw new Error(`sealFile: a file is 1 to ${maxFileSize} bytes`);
  }
  const key = fixed?.key ?? crypto.getRandomValues(new Uint8Array(32));
  const nonce = fixed?.nonce ?? crypto.getRandomValues(new Uint8Array(12));
  if (key.length !== 32 || nonce.length !== 12) {
    throw new Error("sealFile: the key is 32 bytes and the nonce 12");
  }
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: fileAad(itemId, installationId), tagLength: tagBytes * 8 },
      await aesKey(key, "encrypt"),
      plaintext,
    ),
  );
  const body = concat(utf8(fileMagic), sealed);
  const bodySha256 = new Uint8Array(await crypto.subtle.digest("SHA-256", body));

  return { body, key, nonce, bodySha256, size: plaintext.length };
}

/** The checks of inbox.md 7.3, in order. */
export const fileChecks = ["present", "framing", "hash", "open", "length", "content"] as const;
export type FileCheck = (typeof fileChecks)[number];

/** A failed check: its step (1 to 6), its name and the reason the phone records. */
export class FileBodyError extends Error {
  readonly step: number;
  readonly check: FileCheck;
  readonly reason: "file_missing" | "file_invalid";

  constructor(check: FileCheck, detail: string) {
    super(`${check}: ${detail}`);
    this.name = "FileBodyError";
    this.check = check;
    this.step = fileChecks.indexOf(check) + 1;
    this.reason = check === "present" ? "file_missing" : "file_invalid";
  }
}

const pdfMagic = utf8("%PDF-");

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return bytes.length >= prefix.length && equalBytes(bytes.subarray(0, prefix.length), prefix);
}

/**
 * Runs the six checks of inbox.md 7.3 on what the server answered (null for a 404) and returns the
 * file's bytes, or throws a FileBodyError. A CSV file has no content check.
 */
export async function openFile(body: Bytes | null, file: FileProposal, itemId: string, installationId: string): Promise<Bytes> {
  const aad = fileAad(itemId, installationId);
  if (body === null) {
    throw new FileBodyError("present", "the server has no body");
  }
  if (body.length < minBodySize || body.length > maxBodySize || !startsWith(body, utf8(fileMagic))) {
    throw new FileBodyError("framing", "wrong length or magic");
  }
  if (!equalBytes(new Uint8Array(await crypto.subtle.digest("SHA-256", body)), file.body_sha256)) {
    throw new FileBodyError("hash", "body_sha256 differs");
  }
  let plaintext: Bytes;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: file.nonce, additionalData: aad, tagLength: tagBytes * 8 },
        await aesKey(file.key, "decrypt"),
        body.subarray(fileMagic.length),
      ),
    );
  } catch {
    throw new FileBodyError("open", "AES-GCM does not open");
  }
  if (plaintext.length !== file.size) {
    throw new FileBodyError("length", "the file is not size bytes");
  }
  if (file.media_type === "application/pdf" && !startsWith(plaintext, pdfMagic)) {
    throw new FileBodyError("content", "a PDF starts with %PDF-");
  }

  return plaintext;
}
