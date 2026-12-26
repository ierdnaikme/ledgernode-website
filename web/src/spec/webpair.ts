// The claim and pairing payloads of web-pair.md: strict parsing with the spec's error codes and
// check order, the canonical encodings of the texts the browser produces, and the confirmation MAC.
// Payload objects keep the wire member names and canonical text, so a parsed payload can be sent
// back as it is. No window, no document.

import {
  type Bytes,
  ByteFormatError,
  base64urlDecode,
  concat,
  frame,
  utf8,
} from "../crypto/bytes";
import { isP256Point } from "../crypto/ecdsa";
import { hmacSha256, hmacSha256Verify } from "../crypto/hmac";
import { SpecError, type SpecCode } from "./errors";
import { type JsonObject, type JsonValue, JsonSyntaxError, decodeUtf8, hasExactly, isObject, parseJson } from "./json";

export const version = 1;
export const protocolClaim = "ln-web-claim";
export const protocolPair = "ln-web-pair";
/** A payload is at most 16 KiB (conventions.md section 1). */
export const maxPayloadBytes = 16 * 1024;
/** The domain string of the pairing MAC (conventions.md section 10). */
export const macDomain = "LNWEB-PAIR-CONFIRM-v1";

export interface ParseOptions {
  /** Accepts http://localhost:<port> and http://127.0.0.1:<port>. For test tools, never the app. */
  allowLoopbackOrigin?: boolean;
}

export interface ClaimQr {
  origin: string;
  setup_token: string;
}

export interface ClaimRequest {
  phone_inbox_public_key: string;
  phone_signing_public_key: string;
  setup_token: string;
}

export interface PairStartRequest {
  browser_label: string;
  browser_recipient_public_key: string;
  browser_signing_public_key: string;
}

export interface PairingQr {
  browser_device_id: string;
  browser_label: string;
  browser_recipient_public_key: string;
  browser_signing_public_key: string;
  origin: string;
  pairing_id: string;
  pairing_secret: string;
}

export interface PhonePayload {
  installation_id: string;
  phone_device_id: string;
  phone_inbox_public_key: string;
  phone_signing_public_key: string;
}

export interface CompleteRequest {
  confirmation_mac: string;
  phone: PhonePayload;
}

export type StatusAnswer =
  | { state: "waiting" | "cancelled" }
  | { state: "completed"; confirmation_mac: string; phone: PhonePayload };

// ---- Field checks (conventions.md) ----

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const labelPattern = /^[\x20-\x7e]{1,64}$/;
const dnsLabelPattern = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Lowercase, hyphenated UUID text. The version nibble is not checked. */
export function validUuid(text: string): boolean {
  return uuidPattern.test(text);
}

/** 1 to 64 printable ASCII characters with no leading or trailing space. */
export function validLabel(text: string): boolean {
  return labelPattern.test(text) && !text.startsWith(" ") && !text.endsWith(" ");
}

function validPort(port: string): boolean {
  if (!/^[1-9][0-9]{0,4}$/.test(port)) {
    return false;
  }
  const n = Number(port);

  return n >= 1 && n <= 65535;
}

/** conventions.md section 6. */
export function validOrigin(text: string, allowLoopback: boolean): boolean {
  if (text.startsWith("https://")) {
    const host = text.slice("https://".length);
    const labels = host.split(".");
    const tld = labels[labels.length - 1] ?? "";

    // The host has at least one dot, valid DNS labels, no port/path/query/userinfo, and a
    // non-digit-leading top-level label (rejecting IPv4 literals).
    return (
      host.length >= 3 &&
      host.length <= 253 &&
      labels.length >= 2 &&
      labels.every((l) => dnsLabelPattern.test(l)) &&
      !/^[0-9]/.test(tld)
    );
  }
  if (!allowLoopback) {
    return false;
  }
  for (const prefix of ["http://localhost:", "http://127.0.0.1:"]) {
    if (text.startsWith(prefix)) {
      return validPort(text.slice(prefix.length));
    }
  }

  return false;
}

function decodes(text: string, length: number): boolean {
  try {
    base64urlDecode(text, length);

    return true;
  } catch (error) {
    if (error instanceof ByteFormatError) {
      return false;
    }
    throw error;
  }
}

// ---- Shape ----

interface Shape {
  strings: readonly string[];
  integers: readonly string[];
}

function payloadText(input: string | Uint8Array): string {
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    try {
      text = decodeUtf8(input);
    } catch {
      throw new SpecError("payload.malformed", "not UTF-8");
    }
  }
  if (utf8(text).length > maxPayloadBytes) {
    throw new SpecError("payload.malformed", "payload too large");
  }

  return text;
}

function strictObject(input: string | Uint8Array): JsonObject {
  let value: JsonValue;
  try {
    value = parseJson(payloadText(input), "reject").value;
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw new SpecError("payload.malformed", `not strict JSON: ${error.message}`, { cause: error });
    }
    throw error;
  }
  if (!isObject(value)) {
    throw new SpecError("payload.malformed", "not a JSON object");
  }

  return value;
}

/** Checks the exact member set and the member types. Values are not checked yet. */
function shapeOf(object: JsonObject, shape: Shape): Record<string, string | number> {
  if (!hasExactly(object, [...shape.strings, ...shape.integers])) {
    throw new SpecError("payload.malformed", "wrong member set");
  }
  const out: Record<string, string | number> = {};
  for (const name of shape.strings) {
    const member = object[name];
    if (typeof member !== "string") {
      throw new SpecError("payload.malformed", `${name} is not a string`);
    }
    out[name] = member;
  }
  for (const name of shape.integers) {
    const member = object[name];
    if (typeof member !== "number") {
      throw new SpecError("payload.malformed", `${name} is not an integer`);
    }
    out[name] = member;
  }

  return out;
}

type Fields = Record<string, string | number>;

function check(ok: boolean, code: SpecCode, name: string): void {
  if (!ok) {
    throw new SpecError(code, name);
  }
}

function identify(fields: Fields, protocol: string): void {
  check(fields.v === version && fields.protocol === protocol, "payload.unsupported", "v or protocol");
}

function checkKey(fields: Fields, name: string): void {
  const text = fields[name] as string;
  if (!decodes(text, 65)) {
    throw new SpecError("payload.bad_key", `${name}: not canonical base64url of 65 bytes`);
  }
  check(isP256Point(base64urlDecode(text, 65)), "payload.bad_key", `${name}: not a P-256 point`);
}

function checkUuid(fields: Fields, name: string): void {
  check(validUuid(fields[name] as string), "payload.bad_id", `${name}: not a lowercase UUID`);
}

function checkB32(fields: Fields, name: string, code: SpecCode): void {
  check(decodes(fields[name] as string, 32), code, `${name}: not canonical base64url of 32 bytes`);
}

function checkOrigin(fields: Fields, options: ParseOptions): void {
  check(validOrigin(fields.origin as string, options.allowLoopbackOrigin === true), "payload.bad_origin", "origin");
}

function checkLabel(fields: Fields, name: string): void {
  check(validLabel(fields[name] as string), "payload.bad_label", name);
}

const phoneShape: Shape = {
  strings: ["installation_id", "phone_device_id", "phone_inbox_public_key", "phone_signing_public_key", "protocol"],
  integers: ["v"],
};

function pick<T>(fields: Fields, names: readonly (keyof T & string)[]): T {
  const out: Record<string, string> = {};
  for (const name of names) {
    out[name] = fields[name] as string;
  }

  return out as T;
}

const phoneNames = ["installation_id", "phone_device_id", "phone_inbox_public_key", "phone_signing_public_key"] as const;

/** The phone's member values, in member order, once its shape has passed. */
function checkPhoneValues(fields: Fields): PhonePayload {
  identify(fields, protocolPair);
  checkUuid(fields, "installation_id");
  checkUuid(fields, "phone_device_id");
  checkKey(fields, "phone_inbox_public_key");
  checkKey(fields, "phone_signing_public_key");

  return pick<PhonePayload>(fields, phoneNames);
}

// ---- Parsers. Each takes the payload text (or its UTF-8 bytes). ----

export function parseClaimQr(input: string | Uint8Array, options: ParseOptions = {}): ClaimQr {
  const fields = shapeOf(strictObject(input), { strings: ["origin", "protocol", "setup_token"], integers: ["v"] });
  identify(fields, protocolClaim);
  checkOrigin(fields, options);
  checkB32(fields, "setup_token", "payload.bad_token");

  return pick<ClaimQr>(fields, ["origin", "setup_token"]);
}

export function parseClaimRequest(input: string | Uint8Array): ClaimRequest {
  const fields = shapeOf(strictObject(input), {
    strings: ["phone_inbox_public_key", "phone_signing_public_key", "protocol", "setup_token"],
    integers: ["v"],
  });
  identify(fields, protocolClaim);
  checkKey(fields, "phone_inbox_public_key");
  checkKey(fields, "phone_signing_public_key");
  checkB32(fields, "setup_token", "payload.bad_token");

  return pick<ClaimRequest>(fields, ["phone_inbox_public_key", "phone_signing_public_key", "setup_token"]);
}

export function parsePairStartRequest(input: string | Uint8Array): PairStartRequest {
  const fields = shapeOf(strictObject(input), {
    strings: ["browser_label", "browser_recipient_public_key", "browser_signing_public_key", "protocol"],
    integers: ["v"],
  });
  identify(fields, protocolPair);
  checkLabel(fields, "browser_label");
  checkKey(fields, "browser_recipient_public_key");
  checkKey(fields, "browser_signing_public_key");

  return pick<PairStartRequest>(fields, ["browser_label", "browser_recipient_public_key", "browser_signing_public_key"]);
}

export function parsePairingQr(input: string | Uint8Array, options: ParseOptions = {}): PairingQr {
  const fields = shapeOf(strictObject(input), {
    strings: [
      "browser_device_id",
      "browser_label",
      "browser_recipient_public_key",
      "browser_signing_public_key",
      "origin",
      "pairing_id",
      "pairing_secret",
      "protocol",
    ],
    integers: ["v"],
  });
  identify(fields, protocolPair);
  checkUuid(fields, "browser_device_id");
  checkLabel(fields, "browser_label");
  checkKey(fields, "browser_recipient_public_key");
  checkKey(fields, "browser_signing_public_key");
  checkOrigin(fields, options);
  checkB32(fields, "pairing_id", "payload.bad_id");
  checkB32(fields, "pairing_secret", "payload.bad_secret");

  return pick<PairingQr>(fields, [
    "browser_device_id",
    "browser_label",
    "browser_recipient_public_key",
    "browser_signing_public_key",
    "origin",
    "pairing_id",
    "pairing_secret",
  ]);
}

export function parsePhonePayload(input: string | Uint8Array): PhonePayload {
  return checkPhoneValues(shapeOf(strictObject(input), phoneShape));
}

/**
 * The nested phone shape is checked first (payload.malformed), then confirmation_mac
 * (payload.bad_mac), then the phone's values (decided item 34).
 */
function completeFrom(object: JsonObject): CompleteRequest {
  const mac = object.confirmation_mac;
  if (typeof mac !== "string") {
    throw new SpecError("payload.malformed", "confirmation_mac is not a string");
  }
  const phone = object.phone;
  if (!isObject(phone)) {
    throw new SpecError("payload.malformed", "phone is not an object");
  }
  const phoneFields = shapeOf(phone, phoneShape);
  check(decodes(mac, 32), "payload.bad_mac", "confirmation_mac: not canonical base64url of 32 bytes");

  return { confirmation_mac: mac, phone: checkPhoneValues(phoneFields) };
}

export function parseCompleteRequest(input: string | Uint8Array): CompleteRequest {
  const object = strictObject(input);
  if (!hasExactly(object, ["confirmation_mac", "phone"])) {
    throw new SpecError("payload.malformed", "wrong member set");
  }

  return completeFrom(object);
}

/** The body of GET /v1/pair/{id}/status, which the browser validates. */
export function parseStatusAnswer(input: string | Uint8Array): StatusAnswer {
  const object = strictObject(input);
  const state = object.state;
  if (typeof state !== "string") {
    throw new SpecError("payload.malformed", "state is not a string");
  }
  switch (state) {
    case "waiting":
    case "cancelled":
      if (!hasExactly(object, ["state"])) {
        throw new SpecError("payload.malformed", "wrong member set");
      }

      return { state };
    case "completed": {
      if (!hasExactly(object, ["confirmation_mac", "phone", "state"])) {
        throw new SpecError("payload.malformed", "wrong member set");
      }
      const complete = completeFrom(object);

      return { state, confirmation_mac: complete.confirmation_mac, phone: complete.phone };
    }
    default:
      throw new SpecError("payload.malformed", "unknown state");
  }
}

// ---- Canonical encodings of the texts the browser produces ----
// Members are in ASCII byte order of their names, with no whitespace. Values are validated
// elsewhere; JSON.stringify of a printable ASCII string escapes only " and \.

function member(name: string, value: string | number): string {
  return `${JSON.stringify(name)}:${typeof value === "number" ? String(value) : JSON.stringify(value)}`;
}

function objectText(members: [string, string | number][]): string {
  return `{${members.map(([name, value]) => member(name, value)).join(",")}}`;
}

/** The claim QR text. */
export function encodeClaimQr(qr: ClaimQr): string {
  return objectText([
    ["origin", qr.origin],
    ["protocol", protocolClaim],
    ["setup_token", qr.setup_token],
    ["v", version],
  ]);
}

/** The body of POST /v1/pair/start. */
export function encodePairStartRequest(request: PairStartRequest): string {
  return objectText([
    ["browser_label", request.browser_label],
    ["browser_recipient_public_key", request.browser_recipient_public_key],
    ["browser_signing_public_key", request.browser_signing_public_key],
    ["protocol", protocolPair],
    ["v", version],
  ]);
}

/** The pairing QR text. */
export function encodePairingQr(qr: PairingQr): string {
  return objectText([
    ["browser_device_id", qr.browser_device_id],
    ["browser_label", qr.browser_label],
    ["browser_recipient_public_key", qr.browser_recipient_public_key],
    ["browser_signing_public_key", qr.browser_signing_public_key],
    ["origin", qr.origin],
    ["pairing_id", qr.pairing_id],
    ["pairing_secret", qr.pairing_secret],
    ["protocol", protocolPair],
    ["v", version],
  ]);
}

// ---- The confirmation MAC ----

function frameAll(...texts: string[]): Bytes {
  return concat(...texts.map((text) => frame(utf8(text))));
}

/** canonical_browser: the framed browser fields, in the spec's order. */
export function canonicalBrowser(qr: PairingQr): Bytes {
  return frameAll(
    String(version),
    protocolPair,
    qr.origin,
    qr.pairing_id,
    qr.browser_device_id,
    qr.browser_label,
    qr.browser_recipient_public_key,
    qr.browser_signing_public_key,
  );
}

/** canonical_phone: the signing key comes before the inbox key, unlike the JSON member order. */
export function canonicalPhone(phone: PhonePayload): Bytes {
  return frameAll(
    String(version),
    protocolPair,
    phone.installation_id,
    phone.phone_device_id,
    phone.phone_signing_public_key,
    phone.phone_inbox_public_key,
  );
}

/** ASCII("LNWEB-PAIR-CONFIRM-v1") || frame(canonical_browser) || frame(canonical_phone). */
export function macInput(qr: PairingQr, phone: PhonePayload): Bytes {
  return concat(utf8(macDomain), frame(canonicalBrowser(qr)), frame(canonicalPhone(phone)));
}

function secretKey(qr: PairingQr): Bytes {
  try {
    return base64urlDecode(qr.pairing_secret, 32);
  } catch (error) {
    if (error instanceof ByteFormatError) {
      throw new SpecError("payload.bad_secret", "pairing_secret", { cause: error });
    }
    throw error;
  }
}

/** The confirmation MAC: HMAC-SHA256 under the raw 32-byte pairing secret, as raw bytes. */
export function confirmationMac(qr: PairingQr, phone: PhonePayload): Promise<Bytes> {
  return hmacSha256(secretKey(qr), macInput(qr, phone));
}

/**
 * Verifies the phone's confirmation MAC against the pairing the browser started. phone must be the
 * payload just received, not anything stored earlier. A MAC that is not canonical base64url of 32
 * bytes is payload.bad_mac; a well-formed one that does not verify is pair.mac_mismatch. The
 * comparison runs inside crypto.subtle.verify, which is constant time.
 */
export async function verifyConfirmationMac(qr: PairingQr, phone: PhonePayload, mac: string): Promise<void> {
  let candidate: Bytes;
  try {
    candidate = base64urlDecode(mac, 32);
  } catch (error) {
    if (error instanceof ByteFormatError) {
      throw new SpecError("payload.bad_mac", "confirmation_mac", { cause: error });
    }
    throw error;
  }
  if (!(await hmacSha256Verify(secretKey(qr), candidate, macInput(qr, phone)))) {
    throw new SpecError("pair.mac_mismatch", "confirmation MAC does not verify");
  }
}

/** The phone's check that the QR's origin is the one it pinned. */
export function checkPinnedOrigin(pinned: string, qrOrigin: string): void {
  if (pinned !== qrOrigin) {
    throw new SpecError("pair.origin_mismatch", "origin differs from the pinned origin");
  }
}
