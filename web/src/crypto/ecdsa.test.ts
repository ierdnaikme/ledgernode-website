import envelopes from "../../../spec/vectors/envelope-v1.json";
import { describe, expect, it } from "../test/runner";
import { type Bytes, base64urlDecode, concat, hexToBytes, utf8 } from "./bytes";
import { ecdsaSign, ecdsaVerify } from "./ecdsa";
import { importP256PrivateKey } from "./hpke";
import keys from "../../../spec/vectors/keys.json";

type Case = (typeof envelopes.cases)[number];

const groupOrder = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

interface Signed {
  publicKey: Bytes;
  message: Bytes;
  signature: Bytes;
}

/** The signed bytes, the signature and the pinned key of an envelope case (envelope.md section 6). */
function signed(c: Case): Signed {
  const envelope = hexToBytes((c as { envelope_hex: string }).envelope_hex);
  const pins = (c.reader as { pins: { phone_signing_public_key: string } }).pins;

  return {
    publicKey: base64urlDecode(pins.phone_signing_public_key, 65),
    message: concat(utf8("LNWEB-MIRROR-SIG-v1"), envelope.subarray(8, envelope.length - 64)),
    signature: envelope.slice(envelope.length - 64),
  };
}

function scalarBytes(value: bigint): Bytes {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }

  return out;
}

function toBigInt(bytes: Uint8Array): bigint {
  return bytes.reduce((acc, b) => (acc << 8n) | BigInt(b), 0n);
}

function withParts(signature: Bytes, r: bigint | undefined, s: bigint | undefined): Bytes {
  return concat(r === undefined ? signature.subarray(0, 32) : scalarBytes(r), s === undefined ? signature.subarray(32) : scalarBytes(s));
}

const small = envelopes.cases.find((c) => c.name === "small-v5");
if (!small) {
  throw new Error("no small-v5 case");
}
const base = signed(small);

describe("ecdsa verification of the envelope signatures", () => {
  it("verifies the signature of every valid envelope case", async () => {
    const valid = envelopes.cases.filter((c) => "envelope_hex" in c && c.expect.ok === true);
    expect(valid.length >= 6).toBe(true);
    for (const c of valid) {
      const { publicKey, message, signature } = signed(c);
      if (!(await ecdsaVerify(publicKey, message, signature))) {
        throw new Error(`the signature of ${c.name} did not verify`);
      }
    }
  });

  it("rejects the signature-invalid cases", async () => {
    const invalid = envelopes.cases.filter((c) => "envelope_hex" in c && c.expect.code === "signature.invalid");
    expect(invalid.length >= 6).toBe(true);
    for (const c of invalid) {
      const { publicKey, message, signature } = signed(c);
      if (await ecdsaVerify(publicKey, message, signature)) {
        throw new Error(`the signature of ${c.name} verified`);
      }
    }
  });

  it("accepts the high-S twin of a signature", async () => {
    const s = toBigInt(base.signature.subarray(32));
    const twin = withParts(base.signature, undefined, groupOrder - s);
    expect(twin.length).toBe(64);
    expect(await ecdsaVerify(base.publicKey, base.message, base.signature)).toBe(true);
    expect(await ecdsaVerify(base.publicKey, base.message, twin)).toBe(true);
  });

  it("rejects zero and out-of-range r and s", async () => {
    const r = toBigInt(base.signature.subarray(0, 32));
    const s = toBigInt(base.signature.subarray(32));
    const bad: [string, Bytes][] = [
      ["r = 0", withParts(base.signature, 0n, undefined)],
      ["s = 0", withParts(base.signature, undefined, 0n)],
      ["r = n", withParts(base.signature, groupOrder, undefined)],
      ["s = n", withParts(base.signature, undefined, groupOrder)],
      ["r = n + r (same value mod n)", withParts(base.signature, groupOrder + r, undefined)],
      ["s = n + s (same value mod n)", withParts(base.signature, undefined, groupOrder + s)],
      ["r = 2^256 - 1", withParts(base.signature, 2n ** 256n - 1n, undefined)],
      ["all zero", new Uint8Array(64)],
      ["63 bytes", base.signature.slice(0, 63)],
      ["65 bytes", concat(base.signature, Uint8Array.of(0))],
      ["empty", new Uint8Array(0)],
    ];
    for (const [name, signature] of bad) {
      if (await ecdsaVerify(base.publicKey, base.message, signature)) {
        throw new Error(`${name} verified`);
      }
    }
  });
});

describe("ecdsa one-bit flips", () => {
  it("fails for a flipped bit in every signature byte", async () => {
    for (let i = 0; i < 64; i++) {
      const signature = base.signature.slice();
      signature[i] = signature[i]! ^ (1 << (i % 8));
      if (await ecdsaVerify(base.publicKey, base.message, signature)) {
        throw new Error(`a flipped bit in signature[${i}] verified`);
      }
    }
  });

  it("fails for a flipped bit across the signed bytes", async () => {
    // Every 5th byte keeps the test fast on a slow runner; the first and last bytes are included.
    const indexes = new Set<number>([0, base.message.length - 1]);
    for (let i = 0; i < base.message.length; i += 5) {
      indexes.add(i);
    }
    for (const i of indexes) {
      const message = base.message.slice();
      message[i] = message[i]! ^ (1 << (i % 8));
      if (await ecdsaVerify(base.publicKey, message, base.signature)) {
        throw new Error(`a flipped bit in message[${i}] verified`);
      }
    }
  });

  it("fails for a flipped bit in the signing key", async () => {
    for (let i = 33; i < 65; i += 4) {
      const publicKey = base.publicKey.slice();
      publicKey[i] = publicKey[i]! ^ (1 << (i % 8));
      let verified = false;
      try {
        verified = await ecdsaVerify(publicKey, base.message, base.signature);
      } catch {
        // A point off the curve is refused by the import. That is a failure too.
      }
      expect(verified).toBe(false);
    }
  });

  it("refuses a compressed or short public key", async () => {
    await expect(ecdsaVerify(base.publicKey.slice(0, 33), base.message, base.signature)).rejects.toThrow();
    await expect(ecdsaVerify(concat(Uint8Array.of(0x02), base.publicKey.subarray(1, 33), new Uint8Array(32)), base.message, base.signature)).rejects.toThrow();
  });
});

describe("ecdsa signing", () => {
  it("signs with a non-extractable vector key; the vector public key verifies it", async () => {
    const signing = keys.browsers.A.signing;
    const publicKey = base64urlDecode(signing.public_key, 65);
    const key = await importP256PrivateKey(hexToBytes(signing.private_scalar_hex), publicKey, "ECDSA", ["sign"]);
    expect(key.extractable).toBe(false);
    const message = utf8("signed in Chrome");
    const first = await ecdsaSign(key, message);
    const second = await ecdsaSign(key, message);
    expect(first.length).toBe(64);
    expect(await ecdsaVerify(publicKey, message, first)).toBe(true);
    expect(await ecdsaVerify(publicKey, message, second)).toBe(true);
    // A randomized signature differs from the next one; a changed message or key does not verify.
    expect(Array.from(first).join() === Array.from(second).join()).toBe(false);
    expect(await ecdsaVerify(publicKey, utf8("another message"), first)).toBe(false);
    expect(await ecdsaVerify(base64urlDecode(keys.browsers.B.signing.public_key, 65), message, first)).toBe(false);
  });

  it("refuses a key without the sign usage", async () => {
    const signing = keys.browsers.A.signing;
    const key = await importP256PrivateKey(hexToBytes(signing.private_scalar_hex), base64urlDecode(signing.public_key, 65), "ECDH", ["deriveBits"]);
    await expect(ecdsaSign(key, utf8("x"))).rejects.toThrow();
  });
});
