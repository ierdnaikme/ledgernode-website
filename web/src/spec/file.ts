// The file.import proposal of inbox.md part 7.1 (Phase 3 Part B): the builder that writes its
// canonical bytes and the strict reader with its structural reasons (malformed, then text_invalid
// for the name). decodeChange (changes.ts) dispatches to it after reading kind and v. No window, no
// document.

import { type Bytes, ByteFormatError, base64urlDecode, base64urlEncode, utf8 } from "../crypto/bytes";
import { type JsonObject, type JsonValue, hasExactly, isObject } from "./json";
import { malformed, reject, validText } from "./proposal";

export const fileKind = "file.import";
export const fileVersion = 1;
/** The snapshot's `accepts` entry that lets a browser send a file (mirror.md section 9). */
export const fileAccepted = "file.import.v1";
/** The largest file, 16 MiB. */
export const maxFileSize = 16 * 1024 * 1024;
/** The longest name, in Unicode scalar values. */
export const maxFileName = 255;
export const fileMediaTypes = ["application/pdf", "text/csv"] as const;
export type FileMediaType = (typeof fileMediaTypes)[number];

/** A file.import proposal: the file's name, type and size, and what opens its body. */
export interface FileProposal {
  body_sha256: Bytes;
  key: Bytes;
  media_type: FileMediaType;
  name: string;
  nonce: Bytes;
  size: number;
}

const fileMembers = ["body_sha256", "key", "media_type", "name", "nonce", "size"] as const;

/** What the UI shows of a file proposal: never its key, nonce or hash. */
export interface FileSummary {
  name: string;
  media_type: FileMediaType;
  size: number;
}

export function fileSummary(f: FileProposal): FileSummary {
  return { name: f.name, media_type: f.media_type, size: f.size };
}

/** The canonical text: members in ASCII order, no whitespace. It does not validate: decodeChange does. */
export function fileText(f: FileProposal): string {
  const file =
    `{"body_sha256":"${base64urlEncode(f.body_sha256)}","key":"${base64urlEncode(f.key)}",` +
    `"media_type":${JSON.stringify(f.media_type)},"name":${JSON.stringify(f.name)},` +
    `"nonce":"${base64urlEncode(f.nonce)}","size":${f.size}}`;

  return `{"file":${file},"kind":"${fileKind}","v":${fileVersion}}`;
}

/** The UTF-8 bytes of the canonical text: the plaintext of an item. */
export function encodeFile(f: FileProposal): Bytes {
  return utf8(fileText(f));
}

function binary(value: JsonValue | undefined, length: number, where: string): Bytes {
  if (typeof value !== "string") {
    throw malformed(where);
  }
  try {
    return base64urlDecode(value, length);
  } catch (error) {
    if (error instanceof ByteFormatError) {
      throw malformed(where);
    }
    throw error;
  }
}

function isMediaType(value: JsonValue | undefined): value is FileMediaType {
  return typeof value === "string" && (fileMediaTypes as readonly string[]).includes(value);
}

/**
 * Reads a file.import v1 whose kind and v decodeChange has read: the exact member sets and the
 * formats (malformed), then the name's text rules (text_invalid).
 */
export function decodeFile(object: JsonObject): FileProposal {
  if (!hasExactly(object, ["file", "kind", "v"])) {
    throw malformed("wrong member set");
  }
  const file = object.file;
  if (!isObject(file) || !hasExactly(file, fileMembers)) {
    throw malformed("file: wrong member set");
  }
  const bodySha256 = binary(file.body_sha256, 32, "body_sha256");
  const key = binary(file.key, 32, "key");
  const nonce = binary(file.nonce, 12, "nonce");
  const mediaType = file.media_type;
  if (!isMediaType(mediaType)) {
    throw malformed("media_type");
  }
  const size = file.size;
  if (typeof size !== "number" || size < 1 || size > maxFileSize) {
    throw malformed("size");
  }
  const name = file.name;
  if (typeof name !== "string") {
    throw malformed("name");
  }
  if (!validText(name, maxFileName)) {
    throw reject("text_invalid", "name");
  }

  return { body_sha256: bodySha256, key, media_type: mediaType, name, nonce, size };
}
