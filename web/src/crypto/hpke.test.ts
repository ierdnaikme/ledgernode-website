import hpkeVectors from "../../../spec/vectors/hpke-v1.json";
import { describe, expect, it } from "../test/runner";
import { type Bytes, bytesToHex, hexToBytes } from "./bytes";
import { HpkeError, decap, encap, importP256PrivateKey, keySchedule, open, seal, sender } from "./hpke";
import keys from "../../../spec/vectors/keys.json";
import { base64urlDecode } from "./bytes";
import { ecdsaVerify } from "./ecdsa";
import { hmacSha256, hmacSha256Verify } from "./hmac";

type Case = (typeof hpkeVectors.cases)[number];

interface KeyCall {
  method: "importKey" | "generateKey";
  extractable: boolean;
  privateKey: boolean;
}

/** Replaces the key-creating methods of crypto.subtle with recorders that call the real ones. */
function recordSubtle(): { calls: KeyCall[]; restore(): void } {
  const subtle = crypto.subtle;
  const calls: KeyCall[] = [];
  const realImport = subtle.importKey.bind(subtle) as (...args: unknown[]) => Promise<CryptoKey>;
  const realGenerate = subtle.generateKey.bind(subtle) as (...args: unknown[]) => Promise<CryptoKey | CryptoKeyPair>;
  const patched = subtle as unknown as Record<string, unknown>;
  patched.importKey = (format: string, data: unknown, algorithm: unknown, extractable: boolean, usages: unknown) => {
    const jwk = data as { d?: string };
    calls.push({ method: "importKey", extractable, privateKey: format === "pkcs8" || (format === "jwk" && jwk.d !== undefined) });

    return realImport(format, data, algorithm, extractable, usages);
  };
  patched.generateKey = (algorithm: unknown, extractable: boolean, usages: unknown) => {
    calls.push({ method: "generateKey", extractable, privateKey: true });

    return realGenerate(algorithm, extractable, usages);
  };

  return {
    calls,
    restore() {
      delete patched.importKey;
      delete patched.generateKey;
    },
  };
}

function find(name: string): Case {
  const found = hpkeVectors.cases.find((c) => c.name === name);
  if (!found) {
    throw new Error(`no hpke case ${name}`);
  }

  return found;
}

function recipient(c: Case): Promise<CryptoKey> {
  return importP256PrivateKey(hexToBytes(c.skR_hex), hexToBytes(c.pkR_hex), "ECDH", ["deriveBits"]);
}

async function opens(c: Case, change: Partial<Record<"enc" | "info" | "aad" | "ciphertext", Bytes>> = {}): Promise<boolean> {
  try {
    await open(
      await recipient(c),
      hexToBytes(c.pkR_hex),
      change.enc ?? hexToBytes(c.enc_hex),
      change.info ?? hexToBytes(c.info_hex),
      change.aad ?? hexToBytes(c.aad_hex),
      change.ciphertext ?? hexToBytes(c.ciphertext_hex),
    );
  } catch (error) {
    if (error instanceof HpkeError) {
      return false;
    }
    throw error;
  }

  return true;
}

function flipped(bytes: Bytes, i: number): Bytes {
  const copy = bytes.slice();
  copy[i] = copy[i]! ^ (1 << (i % 8));

  return copy;
}

describe("hpke known answers", () => {
  it("names the one suite", () => {
    expect(hpkeVectors.suite).toEqual({ kem_id: 16, kdf_id: 1, aead_id: 2, mode: 0 });
  });

  for (const c of hpkeVectors.cases) {
    it(`seals and opens ${c.name}, matching every published intermediate`, async () => {
      const pkR = hexToBytes(c.pkR_hex);
      const ephemeral = { privateKey: hexToBytes(c.skE_hex), publicKey: hexToBytes(c.enc_hex) };

      const encapsulation = await encap(pkR, ephemeral);
      expect(bytesToHex(encapsulation.enc)).toBe(c.enc_hex);
      expect(bytesToHex(encapsulation.dh)).toBe(c.dh_hex);
      expect(bytesToHex(encapsulation.sharedSecret)).toBe(c.shared_secret_hex);

      const decapsulation = await decap(await recipient(c), pkR, hexToBytes(c.enc_hex));
      expect(bytesToHex(decapsulation.dh)).toBe(c.dh_hex);
      expect(bytesToHex(decapsulation.sharedSecret)).toBe(c.shared_secret_hex);

      const schedule = await keySchedule(encapsulation.sharedSecret, hexToBytes(c.info_hex));
      expect(bytesToHex(schedule.key)).toBe(c.key_hex);
      expect(bytesToHex(schedule.baseNonce)).toBe(c.base_nonce_hex);

      const sealed = await seal(pkR, hexToBytes(c.info_hex), hexToBytes(c.aad_hex), hexToBytes(c.plaintext_hex), ephemeral);
      expect(bytesToHex(sealed.enc)).toBe(c.enc_hex);
      expect(bytesToHex(sealed.ciphertext)).toBe(c.ciphertext_hex);

      const plaintext = await open(
        await recipient(c),
        pkR,
        hexToBytes(c.enc_hex),
        hexToBytes(c.info_hex),
        hexToBytes(c.aad_hex),
        hexToBytes(c.ciphertext_hex),
      );
      expect(bytesToHex(plaintext)).toBe(c.plaintext_hex);
    });
  }

  it("seals to a fresh ephemeral key and opens it", async () => {
    const c = find("key-wrap-browser-a");
    const pkR = hexToBytes(c.pkR_hex);
    const info = hexToBytes(c.info_hex);
    const aad = hexToBytes(c.aad_hex);
    const plaintext = hexToBytes(c.plaintext_hex);
    const first = await seal(pkR, info, aad, plaintext);
    const second = await seal(pkR, info, aad, plaintext);
    expect(first.enc.length).toBe(65);
    expect(bytesToHex(first.enc) === bytesToHex(second.enc)).toBe(false);
    const key = await recipient(c);
    expect(bytesToHex(await open(key, pkR, first.enc, info, aad, first.ciphertext))).toBe(c.plaintext_hex);
  });

  it("refuses a second seal call on a single-use sender context", async () => {
    const c = find("key-wrap-browser-a");
    const pkR = hexToBytes(c.pkR_hex);
    const ctx = await sender(pkR, hexToBytes(c.info_hex));
    await ctx.seal(hexToBytes(c.aad_hex), hexToBytes(c.plaintext_hex));
    let threw = false;
    try {
      await ctx.seal(hexToBytes(c.aad_hex), hexToBytes(c.plaintext_hex));
    } catch (error) {
      threw = error instanceof HpkeError;
    }
    expect(threw).toBe(true);
  });
});

describe("hpke failing openings", () => {
  it("opens the unchanged case, as a control", async () => {
    expect(await opens(find("key-wrap-browser-a"))).toBe(true);
  });

  for (const failure of hpkeVectors.open_failures) {
    it(`fails: ${failure.name}`, async () => {
      const c = find(failure.case);
      const value = hexToBytes(failure.value_hex);
      const change = { [failure.mutation.replace("_hex", "")]: value };
      expect(await opens(c, change)).toBe(false);
    });
  }

  it("fails on a compressed or short enc", async () => {
    const c = find("key-wrap-browser-a");
    const enc = hexToBytes(c.enc_hex);
    expect(await opens(c, { enc: enc.slice(0, 33) })).toBe(false);
    expect(await opens(c, { enc: enc.slice(0, 64) })).toBe(false);
    expect(await opens(c, { enc: new Uint8Array(0) })).toBe(false);
  });

  it("fails when the recipient key is another key", async () => {
    const a = find("key-wrap-browser-a");
    const b = find("key-wrap-browser-b");
    const wrongKey = await recipient(b);
    let failed = false;
    try {
      await open(wrongKey, hexToBytes(b.pkR_hex), hexToBytes(a.enc_hex), hexToBytes(a.info_hex), hexToBytes(a.aad_hex), hexToBytes(a.ciphertext_hex));
    } catch (error) {
      failed = error instanceof HpkeError;
    }
    expect(failed).toBe(true);
  });
});

// One bit per byte, the bit position varying with the byte index, so all eight positions are used.
describe("hpke one-bit flips", () => {
  const c = find("key-wrap-browser-a");

  for (const field of ["ciphertext", "aad", "info", "enc"] as const) {
    it(`fails for a flipped bit in every byte of ${field}`, async () => {
      const original = hexToBytes(c[`${field}_hex`]);
      const key = await recipient(c);
      const pkR = hexToBytes(c.pkR_hex);
      for (let i = 0; i < original.length; i++) {
        const parts = {
          enc: hexToBytes(c.enc_hex),
          info: hexToBytes(c.info_hex),
          aad: hexToBytes(c.aad_hex),
          ciphertext: hexToBytes(c.ciphertext_hex),
          [field]: flipped(original, i),
        };
        let failed = false;
        try {
          await open(key, pkR, parts.enc, parts.info, parts.aad, parts.ciphertext);
        } catch (error) {
          failed = error instanceof HpkeError;
        }
        if (!failed) {
          throw new Error(`a flipped bit in ${field}[${i}] still opened`);
        }
      }
    });
  }
});

describe("hpke private keys", () => {
  it("imports and generates every private key as non-extractable", async () => {
    const c = find("key-wrap-browser-a");
    const recorder = recordSubtle();
    try {
      const pkR = hexToBytes(c.pkR_hex);
      const ephemeral = { privateKey: hexToBytes(c.skE_hex), publicKey: hexToBytes(c.enc_hex) };
      const key = await recipient(c);
      const sealed = await seal(pkR, hexToBytes(c.info_hex), hexToBytes(c.aad_hex), hexToBytes(c.plaintext_hex), ephemeral);
      await open(key, pkR, sealed.enc, hexToBytes(c.info_hex), hexToBytes(c.aad_hex), sealed.ciphertext);
      await seal(pkR, new Uint8Array(0), new Uint8Array(0), hexToBytes(c.plaintext_hex));
      // The other modules: an HMAC key, a signing key and a verification key.
      await hmacSha256Verify(hexToBytes(c.key_hex), await hmacSha256(hexToBytes(c.key_hex), pkR), pkR);
      const signing = keys.browsers.A.signing;
      const signingPublic = base64urlDecode(signing.public_key, 65);
      await importP256PrivateKey(hexToBytes(signing.private_scalar_hex), signingPublic, "ECDSA", ["sign"]);
      await ecdsaVerify(signingPublic, pkR, new Uint8Array(64).fill(1));
    } finally {
      recorder.restore();
    }
    const privateImports = recorder.calls.filter((call) => call.method === "importKey" && call.privateKey);
    expect(privateImports.length >= 3).toBe(true);
    expect(recorder.calls.length >= 8).toBe(true);
    expect(recorder.calls.filter((call) => call.method === "generateKey").length).toBe(1);
    expect(recorder.calls.filter((call) => call.extractable).length).toBe(0);
  });
});
