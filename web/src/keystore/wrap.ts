// The wrapping key (spec/web-pair.md, part 3): HKDF-SHA256 over the passkey's 32-byte PRF output,
// with an empty salt and info "LNWEB-UNLOCK-v1", giving a non-extractable AES-256-GCM key. The main
// thread derives it and posts the CryptoKey to the worker, which wraps or unwraps the browser's
// private keys with it. No window, no document: both programs compile this file.

import { type Bytes, utf8 } from "../crypto/bytes";

/** HKDF info of the wrapping key. */
export const unlockInfo = "LNWEB-UNLOCK-v1";
/** AES-GCM additional data of the wrapped recipient key. */
export const recipientWrapData = "LNWEB-KEYWRAP-v1/recipient";
/** AES-GCM additional data of the wrapped signing key. */
export const signingWrapData = "LNWEB-KEYWRAP-v1/signing";
/** HPKE info and AAD prefix used to seal the browser bearer token at rest in IndexedDB. */
export const tokenSealInfo = "LNWEB-TOKEN-v1";
export const tokenSealAadPrefix = "LNWEB-TOKEN-AAD-v1";

/** Length of the PRF output that D2 requires. */
export const prfLength = 32;

/**
 * Enrollment wraps and then unwraps the new keys, so its key can do both. Unlock only unwraps.
 */
export type WrappingPurpose = "enroll" | "unlock";

/**
 * Derives the wrapping key from the PRF output and zeroes the PRF bytes as soon as they are
 * imported, whether or not the derivation succeeds.
 */
export async function deriveWrappingKey(prfOutput: Bytes, purpose: WrappingPurpose): Promise<CryptoKey> {
  if (prfOutput.length !== prfLength) {
    prfOutput.fill(0);
    throw new Error(`the PRF output is ${prfOutput.length} bytes, want ${prfLength}`);
  }
  let material: CryptoKey;
  try {
    material = await crypto.subtle.importKey("raw", prfOutput, "HKDF", false, ["deriveKey"]);
  } finally {
    prfOutput.fill(0);
  }

  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(unlockInfo) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    purpose === "enroll" ? ["wrapKey", "unwrapKey"] : ["unwrapKey"],
  );
}
