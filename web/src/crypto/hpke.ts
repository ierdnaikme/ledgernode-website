// HPKE (RFC 9180) base mode for the one suite ln-web uses: DHKEM(P-256, HKDF-SHA256),
// HKDF-SHA256 and AES-256-GCM. Single-shot seal and open, so the sequence number is always 0 and
// the AEAD nonce is base_nonce (RFC 9180 section 5.2).
//
// WebCrypto's HKDF cannot run Extract on its own, so LabeledExtract and LabeledExpand are built
// from HMAC-SHA256. Every private key is imported or generated non-extractable. This file touches
// neither window nor document.

import { ByteFormatError, type Bytes, base64urlEncode, concat, requireLength, utf8 } from "./bytes";
import { hmacSha256 } from "./hmac";

/** RFC 9180 section 7.1, DHKEM(P-256, HKDF-SHA256). */
const kemId = 0x0010;
/** RFC 9180 section 7.2, HKDF-SHA256. */
const kdfId = 0x0001;
/** RFC 9180 section 7.3, AES-256-GCM. */
const aeadId = 0x0002;

function i2osp2(value: number): Bytes {
  return Uint8Array.of(value >> 8, value & 0xff);
}

/** RFC 9180 section 4.1: suite_id = "KEM" || I2OSP(kem_id, 2). Used inside the KEM. */
const kemSuiteId = concat(utf8("KEM"), i2osp2(kemId));
/** RFC 9180 section 5.1: suite_id = "HPKE" || I2OSP(kem_id, 2) || I2OSP(kdf_id, 2) || I2OSP(aead_id, 2). */
const hpkeSuiteId = concat(utf8("HPKE"), i2osp2(kemId), i2osp2(kdfId), i2osp2(aeadId));
/** RFC 9180 section 4: the version prefix of every labeled input. */
const versionLabel = utf8("HPKE-v1");

/** RFC 9180 section 7.1: Nsecret for DHKEM(P-256, HKDF-SHA256). */
const nSecret = 32;
/** RFC 9180 section 7.1: Npk, the size of a serialized public key. */
const nPk = 65;
/** RFC 9180 section 7.3: Nk and Nn of AES-256-GCM. */
const nK = 32;
const nN = 12;
const tagBits = 128;
/** RFC 9180 section 5.1: the mode byte of base mode. */
const modeBase = 0x00;
const hashLength = 32;

/** The AEAD refused the ciphertext, or an input is malformed. Always means "do not trust". */
export class HpkeError extends Error {
  override name = "HpkeError";
}

/** RFC 9180 section 4: LabeledExtract(salt, label, ikm). An empty salt is Nh zero bytes (RFC 5869). */
async function labeledExtract(suite: Bytes, salt: Bytes, label: string, ikm: Bytes): Promise<Bytes> {
  const key = salt.length === 0 ? new Uint8Array(hashLength) : salt;

  return hmacSha256(key, concat(versionLabel, suite, utf8(label), ikm));
}

/** RFC 9180 section 4: LabeledExpand(prk, label, info, L), then HKDF-Expand (RFC 5869 section 2.3). */
async function labeledExpand(suite: Bytes, prk: Bytes, label: string, info: Bytes, length: number): Promise<Bytes> {
  if (!Number.isInteger(length) || length < 0 || length > 255 * hashLength) {
    throw new HpkeError(`invalid expand length ${length}`);
  }
  const labeledInfo = concat(i2osp2(length), versionLabel, suite, utf8(label), info);
  const out = new Uint8Array(length);
  let previous: Bytes = new Uint8Array(0);
  for (let block = 1, at = 0; at < length; block++) {
    previous = await hmacSha256(prk, concat(previous, labeledInfo, Uint8Array.of(block)));
    out.set(previous.subarray(0, length - at), at);
    at += hashLength;
  }

  return out;
}

/** RFC 9180 section 4.1: ExtractAndExpand(dh, kem_context). */
async function extractAndExpand(dh: Bytes, kemContext: Bytes): Promise<Bytes> {
  const prk = await labeledExtract(kemSuiteId, new Uint8Array(0), "eae_prk", dh);
  try {
    return await labeledExpand(kemSuiteId, prk, "shared_secret", kemContext, nSecret);
  } finally {
    prk.fill(0);
  }
}

function checkPublicKey(publicKey: Bytes, what: string): void {
  requireLength(publicKey, nPk, what);
  if (publicKey[0] !== 0x04) {
    throw new ByteFormatError(`${what}: not an uncompressed point`);
  }
}

/**
 * Imports a P-256 private scalar as a non-extractable key. WebCrypto cannot import a bare scalar,
 * so this goes through JWK, which also needs the matching public point (x, y).
 */
export function importP256PrivateKey(
  scalar: Bytes,
  publicKey: Bytes,
  algorithm: "ECDH" | "ECDSA",
  usages: KeyUsage[],
): Promise<CryptoKey> {
  requireLength(scalar, 32, "P-256 private scalar");
  checkPublicKey(publicKey, "P-256 public key");
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    d: base64urlEncode(scalar),
    x: base64urlEncode(publicKey.subarray(1, 33)),
    y: base64urlEncode(publicKey.subarray(33, 65)),
  };

  return crypto.subtle.importKey("jwk", jwk, { name: algorithm, namedCurve: "P-256" }, false, usages);
}

async function importPublicKey(publicKey: Bytes): Promise<CryptoKey> {
  checkPublicKey(publicKey, "HPKE public key");

  // WebCrypto checks that the point is on the curve.
  return crypto.subtle.importKey("raw", publicKey, { name: "ECDH", namedCurve: "P-256" }, false, []);
}

async function dh(privateKey: CryptoKey, publicKey: Bytes): Promise<Bytes> {
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: await importPublicKey(publicKey) }, privateKey, 256),
  );
}

/** A fixed ephemeral key pair, for known-answer tests only. */
export interface Ephemeral {
  privateKey: Bytes;
  /** The 65-byte public point. */
  publicKey: Bytes;
}

export interface Encapsulation {
  enc: Bytes;
  dh: Bytes;
  sharedSecret: Bytes;
}

/** RFC 9180 section 4.1 Encap(pkR). With no ephemeral key, a fresh non-extractable one is generated. */
export async function encap(recipientPublicKey: Bytes, ephemeral?: Ephemeral): Promise<Encapsulation> {
  let privateKey: CryptoKey;
  let enc: Bytes;
  if (ephemeral) {
    privateKey = await importP256PrivateKey(ephemeral.privateKey, ephemeral.publicKey, "ECDH", ["deriveBits"]);
    enc = ephemeral.publicKey;
  } else {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    privateKey = pair.privateKey;
    enc = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  }
  const shared = await dh(privateKey, recipientPublicKey);

  return { enc, dh: shared, sharedSecret: await extractAndExpand(shared, concat(enc, recipientPublicKey)) };
}

/**
 * RFC 9180 section 4.1 Decap(enc, skR). The public key of the recipient is an input because a
 * non-extractable private key cannot give it back.
 */
export async function decap(
  recipientPrivateKey: CryptoKey,
  recipientPublicKey: Bytes,
  enc: Bytes,
): Promise<{ dh: Bytes; sharedSecret: Bytes }> {
  checkPublicKey(recipientPublicKey, "recipient public key");
  const shared = await dh(recipientPrivateKey, enc);

  return { dh: shared, sharedSecret: await extractAndExpand(shared, concat(enc, recipientPublicKey)) };
}

/** RFC 9180 section 5.1 KeySchedule in base mode (no PSK). */
export async function keySchedule(sharedSecret: Bytes, info: Bytes): Promise<{ key: Bytes; baseNonce: Bytes }> {
  const empty = new Uint8Array(0);
  const pskIdHash = await labeledExtract(hpkeSuiteId, empty, "psk_id_hash", empty);
  const infoHash = await labeledExtract(hpkeSuiteId, empty, "info_hash", info);
  const context = concat(Uint8Array.of(modeBase), pskIdHash, infoHash);
  const secret = await labeledExtract(hpkeSuiteId, sharedSecret, "secret", empty);
  try {
    return {
      key: await labeledExpand(hpkeSuiteId, secret, "key", context, nK),
      baseNonce: await labeledExpand(hpkeSuiteId, secret, "base_nonce", context, nN),
    };
  } finally {
    secret.fill(0);
  }
}

function aesKey(key: Bytes, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, [usage]);
}

export interface Sealed {
  /** The encapsulated key, 65 bytes. */
  enc: Bytes;
  ciphertext: Bytes;
}

/** An HPKE sender context (base mode, sequence number 0) that has not sealed yet. */
export interface Sender {
  /** The encapsulated key, 65 bytes. */
  enc: Bytes;
  /** Seals the one message under aad. */
  seal(aad: Bytes, plaintext: Bytes): Promise<Bytes>;
}

/**
 * RFC 9180 SetupBaseS. A sender whose AAD contains its own enc (an inbox item's header) needs the
 * encapsulated key before it can seal, so setup and sealing are separate steps. ephemeral is for
 * known-answer tests; leave it out everywhere else.
 */
export async function sender(recipientPublicKey: Bytes, info: Bytes, ephemeral?: Ephemeral): Promise<Sender> {
  const encapsulation = await encap(recipientPublicKey, ephemeral);
  let key: Bytes;
  let baseNonce: Bytes;
  try {
    ({ key, baseNonce } = await keySchedule(encapsulation.sharedSecret, info));
  } finally {
    encapsulation.dh.fill(0);
    encapsulation.sharedSecret.fill(0);
  }
  let used = false;

  return {
    enc: encapsulation.enc,
    async seal(aad, plaintext) {
      if (used) {
        throw new HpkeError("HPKE sender context is single-use");
      }
      used = true;
      try {
        const ciphertext = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv: baseNonce, additionalData: aad, tagLength: tagBits },
          await aesKey(key, "encrypt"),
          plaintext,
        );

        return new Uint8Array(ciphertext);
      } finally {
        key.fill(0);
        baseNonce.fill(0);
      }
    },
  };
}

/**
 * RFC 9180 SealBase with sequence number 0. ephemeral is for known-answer tests; leave it out
 * everywhere else.
 */
export async function seal(
  recipientPublicKey: Bytes,
  info: Bytes,
  aad: Bytes,
  plaintext: Bytes,
  ephemeral?: Ephemeral,
): Promise<Sealed> {
  const context = await sender(recipientPublicKey, info, ephemeral);

  return { enc: context.enc, ciphertext: await context.seal(aad, plaintext) };
}

/**
 * RFC 9180 OpenBase with sequence number 0. Any failure (a bad enc, a wrong info or aad, a changed
 * ciphertext) throws HpkeError.
 */
export async function open(
  recipientPrivateKey: CryptoKey,
  recipientPublicKey: Bytes,
  enc: Bytes,
  info: Bytes,
  aad: Bytes,
  ciphertext: Bytes,
): Promise<Bytes> {
  let dhBytes: Bytes | undefined;
  let sharedSecret: Bytes | undefined;
  let key: Bytes | undefined;
  let baseNonce: Bytes | undefined;
  try {
    ({ dh: dhBytes, sharedSecret } = await decap(recipientPrivateKey, recipientPublicKey, enc));
    ({ key, baseNonce } = await keySchedule(sharedSecret, info));
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: baseNonce, additionalData: aad, tagLength: tagBits },
      await aesKey(key, "decrypt"),
      ciphertext,
    );

    return new Uint8Array(plaintext);
  } catch (error) {
    throw new HpkeError("HPKE open failed", { cause: error });
  } finally {
    dhBytes?.fill(0);
    sharedSecret?.fill(0);
    key?.fill(0);
    baseNonce?.fill(0);
  }
}
