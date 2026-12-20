// The inbox item of inbox.md part 1: layout, canonical header, sealing to the phone's inbox key,
// the browser's signature, and validation steps 1 to 6 with their exact codes. Step 7, the
// proposal, is proposal.ts. No window, no document.
//
// The browser only ever BUILDS items (buildItem). The validation and opening functions
// (verifyItem, openItem, and the step functions under them) are for the vector tests and for
// tooling: the browser never opens an item, because only the phone holds the inbox key. The
// production bundle imports nothing from here but buildItem and the outbox helpers, so esbuild
// drops the rest.

import {
  type Bytes,
  base64urlEncode,
  concat,
  equalBytes,
  uint32be,
  utf8,
} from "../crypto/bytes";
import { ecdsaSign, ecdsaVerify, isP256Point } from "../crypto/ecdsa";
import { type Ephemeral, HpkeError, open as hpkeOpen, sender } from "../crypto/hpke";
import { SpecError } from "./errors";
import { keyId, readBinary, readInt, readString, readUuid } from "./envelope";
import { JsonSyntaxError, hasExactly, isObject, parseJson } from "./json";
import { validUuid } from "./webpair";

export const itemMagic = "LNWEBIV1";
export const itemProtocol = "ln-web-inbox";
export const maxItemHeader = 2048;
export const minProposalBytes = 2;
export const maxProposalBytes = 8192;
const tagLength = 16;
export const minItemCiphertext = minProposalBytes + tagLength;
export const maxItemCiphertext = maxProposalBytes + tagLength;
const signatureLength = 64;
const maxSafe = Number.MAX_SAFE_INTEGER;

/** Domain strings (conventions.md section 10). */
export const domainInfo = "LNWEB-INBOX-v1";
export const domainAad = "LNWEB-INBOX-AAD-v1";
export const domainSig = "LNWEB-INBOX-SIG-v1";
export const domainOutboxInfo = "LNWEB-OUTBOX-v1";
export const domainOutboxAad = "LNWEB-OUTBOX-AAD-v1";

export interface ItemHeader {
  browserDeviceId: string;
  /** 32 bytes. */
  browserSigningKeyId: Bytes;
  createdAtMs: number;
  /** 65 bytes, the HPKE encapsulated key. */
  enc: Bytes;
  installationId: string;
  itemId: string;
  /** 32 bytes. */
  phoneInboxKeyId: Bytes;
  protocol: string;
  v: number;
}

/**
 * The canonical header text: members in ASCII byte order, compact, minimal integers. Built by
 * hand, with no encoder sorting. Every string uses only its field's alphabet, so none is escaped.
 */
export function encodeItemHeader(h: ItemHeader): string {
  return (
    `{"browser_device_id":"${h.browserDeviceId}","browser_signing_key_id":"${base64urlEncode(h.browserSigningKeyId)}",` +
    `"created_at_ms":${h.createdAtMs},"enc":"${base64urlEncode(h.enc)}","installation_id":"${h.installationId}",` +
    `"item_id":"${h.itemId}","phone_inbox_key_id":"${base64urlEncode(h.phoneInboxKeyId)}","protocol":"${h.protocol}","v":${h.v}}`
  );
}

/** The HPKE AAD: ASCII("LNWEB-INBOX-AAD-v1") || uint32_be(H) || header. */
export function itemAad(rawHeader: Bytes): Bytes {
  return concat(utf8(domainAad), uint32be(rawHeader.length), rawHeader);
}

/** The AAD of the browser's own copy of a proposal: domain || item_id (36 ASCII bytes) || installation_id (16 bytes). */
export function outboxAad(itemId: string, installationId: string): Bytes {
  if (!validUuid(itemId) || !validUuid(installationId)) {
    throw new Error("outboxAad: malformed ID");
  }
  const installation = new Uint8Array(16);
  const hex = installationId.replaceAll("-", "");
  for (let i = 0; i < 16; i++) {
    installation[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  return concat(utf8(domainOutboxAad), utf8(itemId), installation);
}

/** Joins the parts into an item. */
export function assembleItem(header: Bytes, ciphertext: Bytes, signature: Bytes): Bytes {
  return concat(utf8(itemMagic), uint32be(header.length), header, uint32be(ciphertext.length), ciphertext, signature);
}

/** The signed bytes: ASCII("LNWEB-INBOX-SIG-v1") || item[8 : len - 64]. */
export function signedItemBytes(item: Bytes): Bytes {
  return concat(utf8(domainSig), item.subarray(itemMagic.length, item.length - signatureLength));
}

export interface BuildItemInput {
  installationId: string;
  itemId: string;
  browserDeviceId: string;
  createdAtMs: number;
  /** The phone's inbox public key, 65 bytes (pinned at pairing). */
  phoneInboxPublicKey: Bytes;
  /** The browser's signing private key: non-extractable, usage "sign". */
  signingKey: CryptoKey;
  /** Its 65-byte public key, which a non-extractable key cannot give back. */
  signingPublicKey: Bytes;
  /** The proposal JSON in UTF-8 (proposal.ts encodeProposal), 2 to 8192 bytes. */
  proposal: Bytes;
  /** A fixed ephemeral key, for known-answer tests only. */
  ephemeral?: Ephemeral;
}

/**
 * Builds a signed item: sets up the HPKE context first, writes enc into the header, seals with the
 * header in the AAD, then signs. The signature is randomized (WebCrypto), so two builds of one
 * input differ in their last 64 bytes only when the ephemeral key is fixed.
 */
export async function buildItem(input: BuildItemInput): Promise<Bytes> {
  if (!validUuid(input.installationId) || !validUuid(input.itemId) || !validUuid(input.browserDeviceId)) {
    throw new Error("buildItem: malformed ID");
  }
  if (!Number.isSafeInteger(input.createdAtMs) || input.createdAtMs < 0) {
    throw new Error("buildItem: bad created_at_ms");
  }
  if (!isP256Point(input.phoneInboxPublicKey)) {
    throw new Error("buildItem: the phone inbox key is not a P-256 point");
  }
  if (input.proposal.length < minProposalBytes || input.proposal.length > maxProposalBytes) {
    throw new Error(`buildItem: the proposal is ${input.proposal.length} bytes, want ${minProposalBytes} to ${maxProposalBytes}`);
  }
  const context = await sender(input.phoneInboxPublicKey, utf8(domainInfo), input.ephemeral);
  const header = utf8(
    encodeItemHeader({
      browserDeviceId: input.browserDeviceId,
      browserSigningKeyId: await keyId(input.signingPublicKey),
      createdAtMs: input.createdAtMs,
      enc: context.enc,
      installationId: input.installationId,
      itemId: input.itemId,
      phoneInboxKeyId: await keyId(input.phoneInboxPublicKey),
      protocol: itemProtocol,
      v: 1,
    }),
  );
  const ciphertext = await context.seal(itemAad(header), input.proposal);
  const signature = await ecdsaSign(input.signingKey, signedItemBytes(assembleItem(header, ciphertext, new Uint8Array(signatureLength))));

  return assembleItem(header, ciphertext, signature);
}

// ---- Validation, steps 1 to 6 (tests and tooling) ----

export interface ItemParts {
  header: Bytes;
  ciphertext: Bytes;
  signature: Bytes;
}

function itemError(detail: string): SpecError {
  return new SpecError("item.malformed", detail);
}

/** Step 1: the magic, the length prefixes and the exact total length, checked before any slicing. */
export function splitItem(item: Bytes): ItemParts {
  const fixed = itemMagic.length + 4 + 1 + 4 + minItemCiphertext + signatureLength;
  if (item.length < fixed) {
    throw itemError("too short");
  }
  for (let i = 0; i < itemMagic.length; i++) {
    if (item[i] !== itemMagic.charCodeAt(i)) {
      throw itemError("wrong magic");
    }
  }
  const view = new DataView(item.buffer, item.byteOffset, item.byteLength);
  let offset = itemMagic.length;
  const h = view.getUint32(offset);
  offset += 4;
  if (h < 1 || h > maxItemHeader) {
    throw itemError("header length out of range");
  }
  if (item.length - offset < h + 4 + minItemCiphertext + signatureLength) {
    throw itemError("truncated header");
  }
  const header = item.subarray(offset, offset + h);
  offset += h;
  const c = view.getUint32(offset);
  offset += 4;
  if (c < minItemCiphertext || c > maxItemCiphertext) {
    throw itemError("ciphertext length out of range");
  }
  if (item.length - offset !== c + signatureLength) {
    throw itemError("wrong total length");
  }

  return { header, ciphertext: item.subarray(offset, offset + c), signature: item.subarray(offset + c) };
}

const itemHeaderMembers = [
  "browser_device_id",
  "browser_signing_key_id",
  "created_at_ms",
  "enc",
  "installation_id",
  "item_id",
  "phone_inbox_key_id",
  "protocol",
  "v",
] as const;
const protocolFormat = /^[a-z0-9-]{1,32}$/;

/**
 * Step 2, in the envelope's two phases: header.malformed (member set, types, formats; the last
 * duplicate wins), then header.not_canonical (a duplicate, or a re-encoding that differs).
 */
export function parseItemHeader(raw: Bytes): ItemHeader {
  let text = "";
  for (const byte of raw) {
    if (byte >= 0x80) {
      throw new SpecError("header.malformed", "not ASCII");
    }
    text += String.fromCharCode(byte);
  }
  let parsed;
  try {
    parsed = parseJson(text, "record");
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw new SpecError("header.malformed", `not a JSON object: ${error.message}`);
    }
    throw error;
  }
  const object = parsed.value;
  if (!isObject(object) || !hasExactly(object, itemHeaderMembers)) {
    throw new SpecError("header.malformed", "not an object with exactly the header members");
  }
  const protocol = readString(object, "protocol");
  const header: ItemHeader = {
    browserDeviceId: readUuid(object, "browser_device_id"),
    browserSigningKeyId: readBinary(object, "browser_signing_key_id", 32),
    createdAtMs: readInt(object, "created_at_ms", 0, maxSafe),
    enc: readBinary(object, "enc", 65),
    installationId: readUuid(object, "installation_id"),
    itemId: readUuid(object, "item_id"),
    phoneInboxKeyId: readBinary(object, "phone_inbox_key_id", 32),
    protocol,
    v: readInt(object, "v", 1, maxSafe),
  };
  if (!protocolFormat.test(protocol)) {
    throw new SpecError("header.malformed", "protocol");
  }
  if (parsed.duplicates) {
    throw new SpecError("header.not_canonical", "duplicate member");
  }
  if (encodeItemHeader(header) !== text) {
    throw new SpecError("header.not_canonical", "re-encoding differs");
  }

  return header;
}

/** Step 3. */
export function checkItemSupported(h: ItemHeader): void {
  if (h.v !== 1 || h.protocol !== itemProtocol) {
    throw new SpecError("header.unsupported", "unsupported v or protocol");
  }
}

/** What a reader pinned: the installation and the phone's inbox public key. */
export interface ItemPins {
  installationId: string;
  /** 65 bytes. */
  phoneInboxPublicKey: Bytes;
}

/** A browser the reader accepts items from. */
export interface ItemBrowser {
  deviceId: string;
  /** 65 bytes. */
  signingPublicKey: Bytes;
}

/** Finds a browser by device ID: the phone's paired browsers, or the one authenticated device. */
export type ItemBrowsers = (deviceId: string) => ItemBrowser | undefined;

/** Step 4. It returns the browser whose key must have signed the item. */
export async function checkItemPins(h: ItemHeader, pins: ItemPins, browsers: ItemBrowsers): Promise<ItemBrowser> {
  if (h.installationId !== pins.installationId) {
    throw new SpecError("header.wrong_installation", "installation differs from the pin");
  }
  if (!isP256Point(pins.phoneInboxPublicKey) || !equalBytes(h.phoneInboxKeyId, await keyId(pins.phoneInboxPublicKey))) {
    throw new SpecError("header.wrong_phone_key", "phone inbox key differs from the pin");
  }
  const browser = browsers(h.browserDeviceId);
  if (!browser) {
    throw new SpecError("header.unknown_browser", "browser is not paired");
  }
  if (!isP256Point(browser.signingPublicKey) || !equalBytes(h.browserSigningKeyId, await keyId(browser.signingPublicKey))) {
    throw new SpecError("header.unknown_browser", "signing key differs from the browser's");
  }

  return browser;
}

/** Step 5. */
export async function checkItemSignature(item: Bytes, parts: ItemParts, browser: ItemBrowser): Promise<void> {
  if (!(await ecdsaVerify(browser.signingPublicKey, signedItemBytes(item), parts.signature))) {
    throw new SpecError("signature.invalid", "signature does not verify");
  }
}

/** Steps 1 to 5, which the server runs. */
export async function verifyItem(
  item: Bytes,
  pins: ItemPins,
  browsers: ItemBrowsers,
): Promise<{ header: ItemHeader; parts: ItemParts }> {
  const parts = splitItem(item);
  const header = parseItemHeader(parts.header);
  checkItemSupported(header);
  const browser = await checkItemPins(header, pins, browsers);
  await checkItemSignature(item, parts, browser);

  return { header, parts };
}

export type OpenItemResult =
  | { ok: true; header: ItemHeader; proposal: Bytes }
  /** header is set once step 5 has passed, whatever fails later. */
  | { ok: false; header: ItemHeader | undefined; error: SpecError };

/**
 * Steps 1 to 6 with the phone's inbox key (a non-extractable ECDH key with usage deriveBits). A
 * SpecError becomes the result; any other error is a bug and is thrown.
 */
export async function openItem(
  item: Bytes,
  pins: ItemPins,
  browsers: ItemBrowsers,
  inboxKey: CryptoKey,
): Promise<OpenItemResult> {
  let header: ItemHeader | undefined;
  try {
    const verified = await verifyItem(item, pins, browsers);
    header = verified.header;
    try {
      const proposal = await hpkeOpen(
        inboxKey,
        pins.phoneInboxPublicKey,
        header.enc,
        utf8(domainInfo),
        itemAad(verified.parts.header),
        verified.parts.ciphertext,
      );

      return { ok: true, header, proposal };
    } catch (error) {
      if (error instanceof HpkeError) {
        throw new SpecError("content.open_failed", "HPKE open failed", { cause: error });
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof SpecError) {
      return { ok: false, header, error };
    }
    throw error;
  }
}
