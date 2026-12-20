// Byte helpers for the spec codecs: base64url with the canonical check (conventions.md section 3),
// hex for the vectors, framing (section 9), concatenation and length checks. No window, no
// document: both TypeScript programs compile this file.

/** A Uint8Array over a plain ArrayBuffer, which is what WebCrypto accepts as a BufferSource. */
export type Bytes = Uint8Array<ArrayBuffer>;

/** A value that is not in its canonical byte or text form. */
export class ByteFormatError extends Error {
  override name = "ByteFormatError";
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const decodeTable: Int8Array = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < alphabet.length; i++) {
    table[alphabet.charCodeAt(i)] = i;
  }

  return table;
})();

/** RFC 4648 base64url without padding. */
export function base64urlEncode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += alphabet[n >> 18]! + alphabet[(n >> 12) & 63]! + alphabet[(n >> 6) & 63]! + alphabet[n & 63]!;
  }
  if (bytes.length - i === 1) {
    const n = bytes[i]! << 16;
    out += alphabet[n >> 18]! + alphabet[(n >> 12) & 63]!;
  } else if (bytes.length - i === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += alphabet[n >> 18]! + alphabet[(n >> 12) & 63]! + alphabet[(n >> 6) & 63]!;
  }

  return out;
}

/**
 * Decodes canonical base64url. It rejects padding, the standard alphabet, whitespace, an
 * impossible length and non-zero trailing bits (decode, re-encode, compare). When expectedLength
 * is given, the decoded value must have exactly that many bytes.
 */
export function base64urlDecode(text: string, expectedLength?: number): Bytes {
  if (text.length % 4 === 1) {
    throw new ByteFormatError("base64url: impossible length");
  }
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let at = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const value = code < 128 ? decodeTable[code]! : -1;
    if (value < 0) {
      throw new ByteFormatError("base64url: character outside the alphabet");
    }
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (acc >> bits) & 0xff;
      acc &= (1 << bits) - 1;
    }
  }
  // Leftover bits must be zero, which the round trip checks.
  if (base64urlEncode(out) !== text) {
    throw new ByteFormatError("base64url: not canonical");
  }
  if (expectedLength !== undefined) {
    requireLength(out, expectedLength, "base64url value");
  }

  return out;
}

export function hexToBytes(hex: string): Bytes {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new ByteFormatError("hex: expected lowercase hex of even length");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  }

  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }

  return out;
}

/** The UTF-8 bytes of text. Domain strings and labels are ASCII. */
export function utf8(text: string): Bytes {
  return new TextEncoder().encode(text);
}

export function concat(...parts: Uint8Array[]): Bytes {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }

  return out;
}

export function uint32be(value: number): Bytes {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new ByteFormatError("uint32: out of range");
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);

  return out;
}

/** frame(x) = uint32_be(len(x)) || x */
export function frame(x: Uint8Array): Bytes {
  return concat(uint32be(x.length), x);
}

/** Throws unless bytes has exactly the given length. */
export function requireLength(bytes: Uint8Array, length: number, what: string): void {
  if (bytes.length !== length) {
    throw new ByteFormatError(`${what}: expected ${length} bytes, got ${bytes.length}`);
  }
}

/** Equality that does not stop at the first differing byte. Different lengths are unequal. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }

  return diff === 0;
}
