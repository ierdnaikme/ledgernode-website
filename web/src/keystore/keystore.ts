// The browser's key store, in the worker (spec/web-pair.md, part 3). Enrollment generates a P-256
// recipient key pair (ECDH) and a P-256 signing key pair (ECDSA), wraps each private key as pkcs8
// with AES-256-GCM under the passkey-derived wrapping key, stores the record, then unwraps both as
// non-extractable keys and lets the extractable copies go. Unlock unwraps the stored keys again.
// The unwrapped keys live in this worker's memory until it is terminated. No window, no document.

import { type Bytes, bytesToHex, concat, utf8 } from "../crypto/bytes";
import { open as hpkeOpen, seal as hpkeSeal } from "../crypto/hpke";
import type { Response } from "../db/protocol";
import { unknownId } from "../db/protocol";
import { type DeviceRecord, type EnrolledDevice, type SealedToken, type WrappedKey, eraseAll, readDevice, writeDevice } from "./idb";
import { recipientWrapData, signingWrapData, tokenSealAadPrefix, tokenSealInfo } from "./wrap";

const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;
const ecdsa = { name: "ECDSA", namedCurve: "P-256" } as const;

/** The unwrapped keys this worker holds. */
export interface BrowserKeys {
  recipientKey: CryptoKey;
  recipientPublicKey: Bytes;
  signingKey: CryptoKey;
  signingPublicKey: Bytes;
}

/** What the "This browser" section shows. The worker computes it from the keys it holds. */
export interface KeyInfo {
  label: string;
  stage: DeviceRecord["stage"];
  /** Hex of the SHA-256 of each 65-byte public key. */
  recipientKeyId: string;
  signingKeyId: string;
  /** True only if one of the held private keys is extractable, which must never happen. */
  exportable: boolean;
}

export interface EnrollInput {
  wrappingKey: CryptoKey;
  credentialId: Bytes;
  prfSalt: Bytes;
  label: string;
}

// ---- Messages ----

export type KeystoreRequest =
  | { readonly id: number; readonly type: "keystore.enroll"; readonly input: EnrollInput }
  | { readonly id: number; readonly type: "keystore.unlock"; readonly wrappingKey: CryptoKey }
  | { readonly id: number; readonly type: "keystore.sealToken"; readonly token: string; readonly deviceId: string; readonly installationId: string }
  | { readonly id: number; readonly type: "keystore.info" }
  | { readonly id: number; readonly type: "keystore.erase" };

export type KeyInfoResponse = { readonly id: number; readonly ok: true; readonly type: "keystore.info"; readonly info: KeyInfo; readonly token?: string };
export type SealedTokenResponse = { readonly id: number; readonly ok: true; readonly type: "keystore.sealToken"; readonly sealedToken: SealedToken };
export type KeystoreDoneResponse = { readonly id: number; readonly ok: true; readonly type: "keystore.erase" };

const bearerTokenPattern = /^[A-Za-z0-9_-]{43}$/;

function tokenAad(deviceId: string, installationId: string): Bytes {
  return concat(utf8(tokenSealAadPrefix), utf8("\0"), utf8(deviceId), utf8("\0"), utf8(installationId));
}

/** Seals the bearer token to this browser's own recipient public key so it is never stored in plaintext. */
export async function sealBearerToken(recipientPublicKey: Bytes, token: string, deviceId: string, installationId: string): Promise<SealedToken> {
  if (!bearerTokenPattern.test(token)) {
    throw new Error("malformed bearer token");
  }
  const sealed = await hpkeSeal(recipientPublicKey, utf8(tokenSealInfo), tokenAad(deviceId, installationId), utf8(token));

  return { enc: sealed.enc, ciphertext: sealed.ciphertext };
}

/** Opens a sealed bearer token with the browser's unwrapped non-extractable recipient key. */
export async function openBearerToken(keys: BrowserKeys, sealed: SealedToken, deviceId: string, installationId: string): Promise<string> {
  const plain = await hpkeOpen(keys.recipientKey, keys.recipientPublicKey, sealed.enc, utf8(tokenSealInfo), tokenAad(deviceId, installationId), sealed.ciphertext);
  try {
    const token = new TextDecoder("utf-8", { fatal: true }).decode(plain);
    if (!bearerTokenPattern.test(token)) {
      throw new Error("unsealed bearer token is malformed");
    }

    return token;
  } finally {
    plain.fill(0);
  }
}

// ---- The key operations ----

async function wrap(privateKey: CryptoKey, wrappingKey: CryptoKey, additionalData: string): Promise<WrappedKey> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new Uint8Array(
    await crypto.subtle.wrapKey("pkcs8", privateKey, wrappingKey, { name: "AES-GCM", iv, additionalData: utf8(additionalData) }),
  );

  return { iv, bytes };
}

function unwrap(wrapped: WrappedKey, wrappingKey: CryptoKey, additionalData: string, algorithm: EcKeyImportParams, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.unwrapKey(
    "pkcs8",
    wrapped.bytes,
    wrappingKey,
    { name: "AES-GCM", iv: wrapped.iv, additionalData: utf8(additionalData) },
    algorithm,
    false,
    usages,
  );
}

async function unwrapAll(record: DeviceRecord, wrappingKey: CryptoKey): Promise<BrowserKeys> {
  return {
    recipientKey: await unwrap(record.wrappedRecipientKey, wrappingKey, recipientWrapData, ecdh, ["deriveBits"]),
    recipientPublicKey: record.recipientPublicKey,
    signingKey: await unwrap(record.wrappedSigningKey, wrappingKey, signingWrapData, ecdsa, ["sign"]),
    signingPublicKey: record.signingPublicKey,
  };
}

function requireWrappingKey(key: unknown, usage: KeyUsage): asserts key is CryptoKey {
  if (!(key instanceof CryptoKey) || key.algorithm.name !== "AES-GCM" || !key.usages.includes(usage)) {
    throw new Error(`want an AES-GCM wrapping key that can ${usage}`);
  }
  if (key.extractable) {
    throw new Error("the wrapping key must not be extractable");
  }
}

/**
 * Generates the two key pairs, stores them wrapped, and returns them unwrapped as non-extractable
 * keys. Refuses if a device record already exists: erase first.
 */
export async function enroll(input: EnrollInput): Promise<BrowserKeys> {
  requireWrappingKey(input.wrappingKey, "wrapKey");
  if ((await readDevice()) !== undefined) {
    throw new Error("this browser is already enrolled");
  }
  const recipient = await crypto.subtle.generateKey(ecdh, true, ["deriveBits"]);
  const signing = await crypto.subtle.generateKey(ecdsa, true, ["sign", "verify"]);
  const record: EnrolledDevice = {
    stage: "enrolled",
    credentialId: input.credentialId,
    prfSalt: input.prfSalt,
    label: input.label,
    recipientPublicKey: new Uint8Array(await crypto.subtle.exportKey("raw", recipient.publicKey)),
    signingPublicKey: new Uint8Array(await crypto.subtle.exportKey("raw", signing.publicKey)),
    wrappedRecipientKey: await wrap(recipient.privateKey, input.wrappingKey, recipientWrapData),
    wrappedSigningKey: await wrap(signing.privateKey, input.wrappingKey, signingWrapData),
  };
  await writeDevice(record);

  // The extractable private keys go out of scope here; only the non-extractable copies remain.
  return unwrapAll(record, input.wrappingKey);
}

/** Unwraps the stored keys. A wrong passkey fails here, because AES-GCM refuses the wrapped keys. */
export async function unlock(wrappingKey: CryptoKey): Promise<BrowserKeys> {
  requireWrappingKey(wrappingKey, "unwrapKey");
  const record = await readDevice();
  if (record === undefined) {
    throw new Error("this browser is not enrolled");
  }

  return unwrapAll(record, wrappingKey);
}

async function keyId(publicKey: Bytes): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey)));
}

export async function describe(keys: BrowserKeys, record: DeviceRecord): Promise<KeyInfo> {
  return {
    label: record.label,
    stage: record.stage,
    recipientKeyId: await keyId(keys.recipientPublicKey),
    signingKeyId: await keyId(keys.signingPublicKey),
    exportable: keys.recipientKey.extractable || keys.signingKey.extractable,
  };
}

// ---- The worker's handler ----

export interface KeystoreHandler {
  /** Handles a keystore.* message; undefined for any other message. */
  handle(message: unknown): Promise<Response | KeyInfoResponse | SealedTokenResponse | KeystoreDoneResponse> | undefined;
  /** The keys unwrapped by the last enroll or unlock, for the mirror session (M20 onwards). */
  keys(): BrowserKeys | undefined;
  /** The unsealed bearer token held in worker memory while unlocked, for the outbox. */
  token(): string | undefined;
}

export function createKeystoreHandler(): KeystoreHandler {
  let held: BrowserKeys | undefined;
  let heldToken: string | undefined;

  async function info(id: number): Promise<KeyInfoResponse> {
    const record = await readDevice();
    if (held === undefined || record === undefined) {
      throw new Error("locked: enroll or unlock first");
    }

    return {
      id,
      ok: true,
      type: "keystore.info",
      info: await describe(held, record),
      ...(heldToken === undefined ? {} : { token: heldToken }),
    };
  }

  return {
    keys: () => held,
    token: () => heldToken,
    handle(message) {
      if (typeof message !== "object" || message === null) {
        return undefined;
      }
      const request = message as {
        id?: unknown;
        type?: unknown;
        input?: Partial<EnrollInput>;
        wrappingKey?: unknown;
        token?: unknown;
        deviceId?: unknown;
        installationId?: unknown;
      };
      if (typeof request.type !== "string" || !request.type.startsWith("keystore.")) {
        return undefined;
      }
      const id = typeof request.id === "number" ? request.id : unknownId;

      return (async () => {
        try {
          if (typeof request.id !== "number") {
            throw new Error("malformed message: id must be a number");
          }
          switch (request.type) {
            case "keystore.enroll": {
              const input = request.input;
              if (
                input === undefined ||
                !(input.credentialId instanceof Uint8Array) ||
                !(input.prfSalt instanceof Uint8Array) ||
                typeof input.label !== "string"
              ) {
                throw new Error("malformed keystore.enroll");
              }
              held = await enroll(input as EnrollInput);
              heldToken = undefined;

              return await info(id);
            }
            case "keystore.unlock": {
              held = await unlock(request.wrappingKey as CryptoKey);
              heldToken = undefined;
              const record = await readDevice();
              if (record?.stage === "paired") {
                if (record.sealedToken !== undefined) {
                  heldToken = await openBearerToken(held, record.sealedToken, record.deviceId, record.installationId);
                } else if (typeof record.token === "string") {
                  heldToken = record.token;
                  const sealedToken = await sealBearerToken(held.recipientPublicKey, record.token, record.deviceId, record.installationId);
                  const { token: _legacy, ...rest } = record;
                  await writeDevice({ ...rest, sealedToken });
                }
              }

              return await info(id);
            }
            case "keystore.sealToken": {
              if (held === undefined) {
                throw new Error("locked: enroll or unlock first");
              }
              if (
                typeof request.token !== "string" ||
                typeof request.deviceId !== "string" ||
                typeof request.installationId !== "string"
              ) {
                throw new Error("malformed keystore.sealToken");
              }
              const sealedToken = await sealBearerToken(held.recipientPublicKey, request.token, request.deviceId, request.installationId);
              heldToken = request.token;

              return { id, ok: true, type: "keystore.sealToken", sealedToken } as const;
            }
            case "keystore.info":
              return await info(id);
            case "keystore.erase":
              held = undefined;
              heldToken = undefined;
              await eraseAll();

              return { id, ok: true, type: "keystore.erase" } as const;
            default:
              throw new Error(`unknown message ${request.type}`);
          }
        } catch (error) {
          return { id, ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
        }
      })();
    },
  };
}
