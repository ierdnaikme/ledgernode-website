// HMAC-SHA256 over WebCrypto. Verification goes through crypto.subtle.verify, which compares in
// constant time. Keys are imported non-extractable. No window, no document.

import type { Bytes } from "./bytes";

const algorithm = { name: "HMAC", hash: "SHA-256" } as const;

function importKey(key: Uint8Array<ArrayBuffer>, usage: "sign" | "verify"): Promise<CryptoKey> {
  // WebCrypto refuses a zero-length HMAC key; callers pass a real key.
  return crypto.subtle.importKey("raw", key, algorithm, false, [usage]);
}

/** HMAC-SHA256(key, data), 32 bytes. The key must not be empty. */
export async function hmacSha256(key: Bytes, data: Bytes): Promise<Bytes> {
  const signature = await crypto.subtle.sign(algorithm, await importKey(key, "sign"), data);

  return new Uint8Array(signature);
}

/** True when mac is HMAC-SHA256(key, data). A MAC of any other length is false. */
export async function hmacSha256Verify(key: Bytes, mac: Bytes, data: Bytes): Promise<boolean> {
  return crypto.subtle.verify(algorithm, await importKey(key, "verify"), mac, data);
}
