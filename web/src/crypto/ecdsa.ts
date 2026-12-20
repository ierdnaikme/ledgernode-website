// ECDSA P-256 / SHA-256 signing and verification of a raw r || s signature (envelope.md section 6,
// inbox.md section 1.3). WebCrypto's ECDSA signature format is already r || s. No window, no
// document.

import { ByteFormatError, type Bytes, requireLength } from "./bytes";

/** The order n of the P-256 group, big-endian. */
const groupOrder = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

function scalar(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const b of bytes) {
    value = (value << 8n) | BigInt(b);
  }

  return value;
}

/**
 * Signs message with a non-extractable ECDSA P-256 key (usage "sign") and returns r || s, 64 bytes.
 * The browser's signing key is only ever used through this call. WebCrypto's ECDSA is randomized,
 * so two signatures of one message differ; both verify.
 */
export async function ecdsaSign(privateKey: CryptoKey, message: Bytes): Promise<Bytes> {
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, message));
  if (signature.length !== 64) {
    throw new ByteFormatError("ECDSA signature: not 64 bytes");
  }

  return signature;
}

/**
 * True when signature (64 bytes, r || s) is a valid ECDSA P-256 / SHA-256 signature of message by
 * publicKey (65-byte SEC 1 uncompressed point). Both high-S and low-S are accepted. A zero r or s,
 * or one not below the group order, is false: the range check is explicit and does not depend on the
 * browser. A public key that is not a point on the curve throws from the import.
 */
export async function ecdsaVerify(publicKey: Bytes, message: Bytes, signature: Bytes): Promise<boolean> {
  if (signature.length !== 64) {
    return false;
  }
  for (const half of [signature.subarray(0, 32), signature.subarray(32)]) {
    const value = scalar(half);
    if (value === 0n || value >= groupOrder) {
      return false;
    }
  }
  requireLength(publicKey, 65, "ECDSA public key");
  if (publicKey[0] !== 0x04) {
    throw new ByteFormatError("ECDSA public key: not an uncompressed point");
  }
  const key = await crypto.subtle.importKey("raw", publicKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);

  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, message);
}

const fieldPrime = BigInt("0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff");
const curveB = BigInt("0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b");

/**
 * True when point is a 65-byte SEC 1 uncompressed P-256 point that lies on the curve
 * (y^2 = x^3 - 3x + b over the field, both coordinates below the prime). Synchronous, so the spec
 * codecs can validate a key without WebCrypto (conventions.md section 5).
 */
export function isP256Point(point: Uint8Array): boolean {
  if (point.length !== 65 || point[0] !== 0x04) {
    return false;
  }
  const x = scalar(point.subarray(1, 33));
  const y = scalar(point.subarray(33, 65));
  if (x >= fieldPrime || y >= fieldPrime) {
    return false;
  }
  const left = (y * y) % fieldPrime;
  const right = (((x * x) % fieldPrime) * x - 3n * x + curveB) % fieldPrime;

  return left === (right + fieldPrime) % fieldPrime;
}
