// The mirror envelope of envelope.md: layout, canonical header and validation steps 1 to 10, each
// as its own function so the worker can run them one at a time and time them. Step 11 (the mirror
// content) is mirror.ts. No window, no document.

import {
  type Bytes,
  ByteFormatError,
  base64urlDecode,
  base64urlEncode,
  concat,
  equalBytes,
  hexToBytes,
  uint32be,
  utf8,
} from "../crypto/bytes";
import { ecdsaVerify, isP256Point } from "../crypto/ecdsa";
import { HpkeError, open as hpkeOpen } from "../crypto/hpke";
import { inflate } from "../mirror/inflate";
import { SpecError } from "./errors";
import { JsonSyntaxError, type JsonObject, type JsonValue, hasExactly, isObject, parseJson } from "./json";
import { validUuid } from "./webpair";

export const magic = "LNWEBMV1";
export const protocolName = "ln-web-mirror";
export const maxHeader = 16 * 1024;
export const maxCiphertext = 16 * 1024 * 1024;
export const maxContent = 64 * 1024 * 1024;
export const maxRecipients = 16;
export const maxMinor = 1000;
const signatureLength = 64;
const minCiphertext = 17;
const maxSafe = Number.MAX_SAFE_INTEGER;

/** Domain strings (conventions.md section 10). */
export const domainKey = "LNWEB-MIRROR-KEY-v1";
export const domainKeyAad = "LNWEB-MIRROR-KEY-AAD-v1";
export const domainContent = "LNWEB-MIRROR-CONTENT-v1";
export const domainSig = "LNWEB-MIRROR-SIG-v1";

export interface Recipient {
  browserDeviceId: string;
  /** 32 bytes. */
  browserRecipientKeyId: Bytes;
  /** 65 bytes. */
  enc: Bytes;
  /** 48 bytes. */
  wrappedKey: Bytes;
}

export interface Header {
  contentLength: number;
  createdAtMs: number;
  installationId: string;
  schemaMajor: number;
  schemaMinor: number;
  /** 12 bytes. */
  nonce: Bytes;
  /** 32 bytes. */
  phoneSigningKeyId: Bytes;
  protocol: string;
  recipients: Recipient[];
  v: number;
  version: number;
}

/** What a reader pinned at pairing. */
export interface Pins {
  installationId: string;
  /** 65 bytes. */
  phoneSigningPublicKey: Bytes;
}

/** The browser's identity for opening a key wrap. */
export interface Self {
  deviceId: string;
  /** The recipient private key, non-extractable, usable for deriveBits. */
  recipientKey: CryptoKey;
  /** Its 65-byte public key, which a non-extractable key cannot give back. */
  recipientPublicKey: Bytes;
}

/** What the browser remembers between envelopes. */
export interface State {
  highestVersion: number;
  /** The cached envelope of the highest version, if any. */
  cached?: Bytes | undefined;
}

/** The three variable pieces of an envelope, as views of the original bytes. */
export interface Parts {
  header: Bytes;
  ciphertext: Bytes;
  signature: Bytes;
}

export const sha256 = async (bytes: Bytes): Promise<Bytes> => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

/** A key ID: the SHA-256 of a public key's 65 bytes. */
export const keyId = sha256;

// ---- Step 1: the layout ----

function envelopeError(detail: string): SpecError {
  return new SpecError("envelope.malformed", detail);
}

/** Step 1: the magic, the length prefixes and the exact total length, checked before any slicing. */
export function splitEnvelope(env: Bytes): Parts {
  const fixed = magic.length + 4 + 1 + 4 + minCiphertext + signatureLength;
  if (env.length < fixed) {
    throw envelopeError("too short");
  }
  for (let i = 0; i < magic.length; i++) {
    if (env[i] !== magic.charCodeAt(i)) {
      throw envelopeError("wrong magic");
    }
  }
  const view = new DataView(env.buffer, env.byteOffset, env.byteLength);
  let offset = magic.length;
  const h = view.getUint32(offset);
  offset += 4;
  if (h < 1 || h > maxHeader) {
    throw envelopeError("header length out of range");
  }
  // What remains after the header must still hold a length prefix, a ciphertext and a signature.
  if (env.length - offset < h + 4 + minCiphertext + signatureLength) {
    throw envelopeError("truncated header");
  }
  const header = env.subarray(offset, offset + h);
  offset += h;
  const c = view.getUint32(offset);
  offset += 4;
  if (c < minCiphertext || c > maxCiphertext) {
    throw envelopeError("ciphertext length out of range");
  }
  if (env.length - offset !== c + signatureLength) {
    throw envelopeError("wrong total length");
  }

  return {
    header,
    ciphertext: env.subarray(offset, offset + c),
    signature: env.subarray(offset + c),
  };
}

// ---- Step 2: the header, in two phases ----

function malformed(detail: string): SpecError {
  return new SpecError("header.malformed", detail);
}

export function readInt(object: JsonObject, name: string, low: number, high: number): number {
  const member = object[name];
  if (typeof member !== "number" || member < low || member > high) {
    throw malformed(name);
  }

  return member;
}

export function readString(object: JsonObject, name: string): string {
  const member = object[name];
  if (typeof member !== "string") {
    throw malformed(`${name} is not a string`);
  }

  return member;
}

export function readBinary(object: JsonObject, name: string, length: number): Bytes {
  const text = readString(object, name);
  try {
    return base64urlDecode(text, length);
  } catch (error) {
    if (error instanceof ByteFormatError) {
      throw malformed(`${name}: not canonical base64url of ${length} bytes`);
    }
    throw error;
  }
}

export function readUuid(object: JsonObject, name: string): string {
  const text = readString(object, name);
  if (!validUuid(text)) {
    throw malformed(name);
  }

  return text;
}

const headerMembers = [
  "content_length",
  "created_at_ms",
  "installation_id",
  "mirror_schema_major",
  "mirror_schema_minor",
  "nonce",
  "phone_signing_key_id",
  "protocol",
  "recipients",
  "v",
  "version",
] as const;

const recipientMembers = ["browser_device_id", "browser_recipient_key_id", "enc", "wrapped_key"] as const;
const protocolFormat = /^[a-z0-9-]{1,32}$/;

function readRecipients(object: JsonObject): Recipient[] {
  const list = object.recipients;
  if (!Array.isArray(list) || list.length < 1 || list.length > maxRecipients) {
    throw malformed(`recipients: want 1 to ${maxRecipients} objects`);
  }
  const keys = new Set<string>();
  const devices = new Set<string>();
  const out: Recipient[] = [];
  list.forEach((entry: JsonValue, i) => {
    if (!isObject(entry) || !hasExactly(entry, recipientMembers)) {
      throw malformed(`recipients[${i}]: wrong member set`);
    }
    const browserDeviceId = readUuid(entry, "browser_device_id");
    const browserRecipientKeyId = readBinary(entry, "browser_recipient_key_id", 32);
    const enc = readBinary(entry, "enc", 65);
    const wrappedKey = readBinary(entry, "wrapped_key", 48);
    const idText = base64urlEncode(browserRecipientKeyId);
    if (keys.has(idText) || devices.has(browserDeviceId)) {
      throw malformed(`recipients[${i}]: duplicate key ID or device ID`);
    }
    keys.add(idText);
    devices.add(browserDeviceId);
    out.push({ browserDeviceId, browserRecipientKeyId, enc, wrappedKey });
  });

  return out;
}

function readHeader(object: JsonObject): Header {
  const contentLength = readInt(object, "content_length", 2, maxContent);
  const createdAtMs = readInt(object, "created_at_ms", 0, maxSafe);
  const installationId = readUuid(object, "installation_id");
  const schemaMajor = readInt(object, "mirror_schema_major", 1, maxSafe);
  const schemaMinor = readInt(object, "mirror_schema_minor", 0, maxMinor);
  const nonce = readBinary(object, "nonce", 12);
  const phoneSigningKeyId = readBinary(object, "phone_signing_key_id", 32);
  const protocol = readString(object, "protocol");
  if (!protocolFormat.test(protocol)) {
    throw malformed("protocol");
  }
  const recipients = readRecipients(object);
  const v = readInt(object, "v", 1, maxSafe);
  const version = readInt(object, "version", 1, maxSafe);

  return {
    contentLength,
    createdAtMs,
    installationId,
    schemaMajor,
    schemaMinor,
    nonce,
    phoneSigningKeyId,
    protocol,
    recipients,
    v,
    version,
  };
}

/**
 * The canonical header text: members in ASCII byte order, compact, minimal integers. Built by
 * hand, with no encoder sorting. Every string uses only its field's alphabet, so none is escaped.
 */
export function encodeHeader(h: Header): string {
  const recipients = h.recipients
    .map(
      (r) =>
        `{"browser_device_id":"${r.browserDeviceId}","browser_recipient_key_id":"${base64urlEncode(r.browserRecipientKeyId)}",` +
        `"enc":"${base64urlEncode(r.enc)}","wrapped_key":"${base64urlEncode(r.wrappedKey)}"}`,
    )
    .join(",");

  return (
    `{"content_length":${h.contentLength},"created_at_ms":${h.createdAtMs},"installation_id":"${h.installationId}",` +
    `"mirror_schema_major":${h.schemaMajor},"mirror_schema_minor":${h.schemaMinor},"nonce":"${base64urlEncode(h.nonce)}",` +
    `"phone_signing_key_id":"${base64urlEncode(h.phoneSigningKeyId)}","protocol":"${h.protocol}",` +
    `"recipients":[${recipients}],"v":${h.v},"version":${h.version}}`
  );
}

/**
 * Step 2. Phase (a) parses (the last occurrence of a duplicate wins) and checks the member set,
 * the types and the formats: header.malformed. Phase (b) re-encodes and compares:
 * header.not_canonical. A duplicate member waits for phase (b). It checks the format of v,
 * mirror_schema_major and protocol, not their values (that is step 3).
 */
export function parseHeader(raw: Bytes): Header {
  let text = "";
  for (const byte of raw) {
    if (byte >= 0x80) {
      throw malformed("not ASCII");
    }
    text += String.fromCharCode(byte);
  }
  let parsed;
  try {
    parsed = parseJson(text, "record");
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw malformed(`not a JSON object: ${error.message}`);
    }
    throw error;
  }
  const object = parsed.value;
  if (!isObject(object)) {
    throw malformed("not a JSON object");
  }
  if (!hasExactly(object, headerMembers)) {
    throw malformed("wrong member set");
  }
  const header = readHeader(object);
  if (parsed.duplicates) {
    throw new SpecError("header.not_canonical", "duplicate member");
  }
  if (encodeHeader(header) !== text) {
    throw new SpecError("header.not_canonical", "re-encoding differs");
  }
  const ids = header.recipients.map((r) => base64urlEncode(r.browserRecipientKeyId));
  for (let i = 1; i < ids.length; i++) {
    if (ids[i - 1]! >= ids[i]!) {
      throw new SpecError("header.not_canonical", "recipients are not sorted");
    }
  }

  return header;
}

// ---- Steps 3 to 5: values, pins, signature ----

/** Step 3: v, protocol and mirror_schema_major must be supported values. */
export function checkSupported(h: Header): void {
  if (h.v !== 1 || h.protocol !== protocolName || h.schemaMajor !== 1) {
    throw new SpecError("header.unsupported", "unsupported v, protocol or major version");
  }
}

/** Step 4: the installation and the phone signing key must be the pinned ones. */
export async function checkPins(h: Header, pins: Pins): Promise<void> {
  if (h.installationId !== pins.installationId) {
    throw new SpecError("header.wrong_installation", "installation differs from the pin");
  }
  if (!isP256Point(pins.phoneSigningPublicKey) || !equalBytes(h.phoneSigningKeyId, await keyId(pins.phoneSigningPublicKey))) {
    throw new SpecError("header.wrong_phone_key", "phone signing key differs from the pin");
  }
}

/** The signed bytes: ASCII("LNWEB-MIRROR-SIG-v1") || envelope[8 : len - 64]. */
export function signedBytes(env: Bytes): Bytes {
  return concat(utf8(domainSig), env.subarray(magic.length, env.length - signatureLength));
}

/** Step 5. */
export async function checkSignature(env: Bytes, parts: Parts, pins: Pins): Promise<void> {
  if (!(await ecdsaVerify(pins.phoneSigningPublicKey, signedBytes(env), parts.signature))) {
    throw new SpecError("signature.invalid", "signature does not verify");
  }
}

// ---- Step 6: the version ----

/**
 * Step 6. "noop" means the envelope is byte-identical to the cached one of the same version, and
 * nothing more needs doing.
 */
export function checkVersion(h: Header, state: State, env: Bytes): "open" | "noop" {
  if (h.version < state.highestVersion) {
    throw new SpecError("version.rollback", `version ${h.version} is below ${state.highestVersion}`);
  }
  if (h.version === state.highestVersion && state.cached) {
    if (!equalBytes(state.cached, env)) {
      throw new SpecError("version.replay", "same version, different bytes");
    }

    return "noop";
  }

  return "open";
}

// ---- Steps 7 and 8: the key wrap ----

/** The HPKE AAD of the key wrap: domain || installation_id (16 bytes) || uint64_be(version) || key ID. */
export function keyWrapAad(h: Header, recipientKeyId: Bytes): Bytes {
  const version = new Uint8Array(8);
  new DataView(version.buffer).setBigUint64(0, BigInt(h.version));

  return concat(utf8(domainKeyAad), hexToBytes(h.installationId.replaceAll("-", "")), version, recipientKeyId);
}

/** Steps 7 and 8: find this browser's entry by key ID and device ID, and open its wrap. */
export async function unwrapContentKey(h: Header, self: Self): Promise<Bytes> {
  const id = await keyId(self.recipientPublicKey);
  const entry = h.recipients.find((r) => equalBytes(r.browserRecipientKeyId, id) && r.browserDeviceId === self.deviceId);
  if (!entry) {
    throw new SpecError("recipient.missing", "no entry for this browser");
  }
  let key: Bytes;
  try {
    key = await hpkeOpen(self.recipientKey, self.recipientPublicKey, entry.enc, utf8(domainKey), keyWrapAad(h, id), entry.wrappedKey);
  } catch (error) {
    if (error instanceof HpkeError || error instanceof ByteFormatError) {
      throw new SpecError("recipient.open_failed", "HPKE open failed", { cause: error });
    }
    throw error;
  }
  if (key.length !== 32) {
    throw new SpecError("recipient.open_failed", "the content key is not 32 bytes");
  }

  return key;
}

// ---- Steps 9 and 10: the content ----

/** The content AAD: ASCII("LNWEB-MIRROR-CONTENT-v1") || uint32_be(H) || header. */
export function contentAad(rawHeader: Bytes): Bytes {
  return concat(utf8(domainContent), uint32be(rawHeader.length), rawHeader);
}

/** Step 9: AES-256-GCM, returning the compressed content. */
export async function decryptContent(parts: Parts, h: Header, contentKey: Bytes): Promise<Bytes> {
  try {
    const key = await crypto.subtle.importKey("raw", contentKey, { name: "AES-GCM" }, false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: h.nonce, additionalData: contentAad(parts.header), tagLength: 128 },
      key,
      parts.ciphertext,
    );

    return new Uint8Array(plain);
  } catch (error) {
    throw new SpecError("content.open_failed", "AES-GCM open failed", { cause: error });
  }
}

/** Step 10: inflate to exactly content_length bytes. */
export function inflateContent(compressed: Bytes, h: Header): Promise<Bytes> {
  return inflate(compressed, h.contentLength);
}

// ---- The whole sequence ----

/** The steps the worker times one by one (envelope.md section 7, steps 1 to 10). */
export type StepName =
  | "split" // 1
  | "header" // 2
  | "supported" // 3
  | "pins" // 4
  | "signature" // 5
  | "version" // 6
  | "unwrap" // 7 and 8
  | "decrypt" // 9
  | "inflate"; // 10

/** Runs one step. The default just runs it; the worker passes a timer. */
export type StepRunner = <T>(step: StepName, run: () => T | Promise<T>) => Promise<T>;

const runPlain: StepRunner = async (_step, run) => run();

/** Steps 1 to 5 against the pins. The header is returned only when the signature verified. */
export async function verifyEnvelope(env: Bytes, pins: Pins, step: StepRunner = runPlain): Promise<{ header: Header; parts: Parts }> {
  const parts = await step("split", () => splitEnvelope(env));
  const header = await step("header", () => parseHeader(parts.header));
  await step("supported", () => checkSupported(header));
  await step("pins", () => checkPins(header, pins));
  await step("signature", () => checkSignature(env, parts, pins));

  return { header, parts };
}

export type OpenResult =
  | { ok: true; header: Header; noOp: true }
  /** content is the inflated mirror JSON, not yet parsed: mirror.ts validates it (step 11). */
  | { ok: true; header: Header; noOp: false; content: Bytes }
  /**
   * header is set once step 5 has passed, whatever fails later: the browser stores the highest
   * version seen after step 5 passes (envelope.md section 7).
   */
  | { ok: false; header: Header | undefined; error: SpecError };

/**
 * Runs steps 1 to 10. A SpecError becomes the result; any other error is a bug and is thrown. step
 * wraps every step, so a caller can time them.
 */
export async function openEnvelope(
  env: Bytes,
  pins: Pins,
  self: Self,
  state: State,
  step: StepRunner = runPlain,
): Promise<OpenResult> {
  let header: Header | undefined;
  try {
    const verified = await verifyEnvelope(env, pins, step);
    header = verified.header;
    const decision = await step("version", () => checkVersion(verified.header, state, env));
    if (decision === "noop") {
      return { ok: true, header, noOp: true };
    }
    const contentKey = await step("unwrap", () => unwrapContentKey(verified.header, self));
    const compressed = await step("decrypt", () => decryptContent(verified.parts, verified.header, contentKey));
    const content = await step("inflate", () => inflateContent(compressed, verified.header));

    return { ok: true, header, noOp: false, content };
  } catch (error) {
    if (error instanceof SpecError) {
      return { ok: false, header, error };
    }
    throw error;
  }
}
