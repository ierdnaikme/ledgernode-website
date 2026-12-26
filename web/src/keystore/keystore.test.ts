// The key chain without WebAuthn: a random 32-byte value stands in for the PRF output. The Chrome
// test in web/webtest/passkey_test.go runs the same chain with a real (virtual) passkey.
import { describe, expect, it } from "../test/runner";
import { type DeviceRecord, eraseAll, readDevice, readMirror, writeMirror } from "./idb";
import { enroll, openBearerToken, sealBearerToken, unlock } from "./keystore";
import { deriveWrappingKey } from "./wrap";

/** A P-256 private key as WebCrypto's pkcs8 (with the public key): 138 bytes, plus the GCM tag. */
const wrappedLength = 138 + 16;

const enrolledMembers = [
  "credentialId",
  "label",
  "prfSalt",
  "recipientPublicKey",
  "signingPublicKey",
  "stage",
  "wrappedRecipientKey",
  "wrappedSigningKey",
];

function fakePrf(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

async function enrolled(prf: Uint8Array<ArrayBuffer>) {
  await eraseAll();
  const keys = await enroll({
    wrappingKey: await deriveWrappingKey(new Uint8Array(prf), "enroll"),
    credentialId: crypto.getRandomValues(new Uint8Array(16)),
    prfSalt: crypto.getRandomValues(new Uint8Array(32)),
    label: "Chrome on Mac",
  });
  const record = await readDevice();
  if (record === undefined) {
    throw new Error("no device record");
  }

  return { keys, record };
}

function members(record: DeviceRecord): string[] {
  return Object.keys(record).sort();
}

describe("keystore", () => {
  it("stores exactly the enrolled members, with wrapped keys of the expected length", async () => {
    const { record } = await enrolled(fakePrf());
    expect(members(record)).toEqual(enrolledMembers);
    expect(record.stage).toBe("enrolled");
    expect(record.prfSalt.length).toBe(32);
    expect(record.recipientPublicKey.length).toBe(65);
    expect(record.signingPublicKey.length).toBe(65);
    for (const wrapped of [record.wrappedRecipientKey, record.wrappedSigningKey]) {
      expect(Object.keys(wrapped).sort()).toEqual(["bytes", "iv"]);
      expect(wrapped.iv.length).toBe(12);
      expect(wrapped.bytes.length).toBe(wrappedLength);
    }
    await eraseAll();
  });

  it("holds only non-extractable private keys after enrollment and after unlock", async () => {
    const prf = fakePrf();
    const { keys } = await enrolled(prf);
    for (const key of [keys.recipientKey, keys.signingKey]) {
      expect(key.type).toBe("private");
      expect(key.extractable).toBe(false);
    }
    expect(keys.recipientKey.usages).toEqual(["deriveBits"]);
    expect(keys.signingKey.usages).toEqual(["sign"]);
    const again = await unlock(await deriveWrappingKey(new Uint8Array(prf), "unlock"));
    expect(again.recipientKey.extractable).toBe(false);
    expect(again.signingKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", again.recipientKey)).rejects.toThrow();
    await expect(crypto.subtle.exportKey("jwk", again.signingKey)).rejects.toThrow();
    await eraseAll();
  });

  it("unlocks to the same key pairs", async () => {
    const prf = fakePrf();
    const { keys, record } = await enrolled(prf);
    const again = await unlock(await deriveWrappingKey(new Uint8Array(prf), "unlock"));
    expect(again.recipientPublicKey).toEqual(record.recipientPublicKey);
    // The unwrapped signing key signs for the stored public key.
    const message = new TextEncoder().encode("ln-web");
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, again.signingKey, message);
    const verifier = await crypto.subtle.importKey("raw", record.signingPublicKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifier, signature, message)).toBe(true);
    // The unwrapped recipient key agrees with one from enrollment.
    const peer = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const a = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer.publicKey }, keys.recipientKey, 256));
    const b = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer.publicKey }, again.recipientKey, 256));
    expect(a).toEqual(b);
    await eraseAll();
  });

  it("refuses a wrong passkey, and a second enrollment", async () => {
    const { record } = await enrolled(fakePrf());
    await expect(unlock(await deriveWrappingKey(fakePrf(), "unlock"))).rejects.toThrow();
    await expect(
      enroll({
        wrappingKey: await deriveWrappingKey(fakePrf(), "enroll"),
        credentialId: record.credentialId,
        prfSalt: record.prfSalt,
        label: record.label,
      }),
    ).rejects.toThrow("already enrolled");
    await eraseAll();
  });

  it("refuses an unlock-only key for enrollment", async () => {
    await eraseAll();
    await expect(
      enroll({
        wrappingKey: await deriveWrappingKey(fakePrf(), "unlock"),
        credentialId: new Uint8Array(16),
        prfSalt: new Uint8Array(32),
        label: "Web browser",
      }),
    ).rejects.toThrow("wrapKey");
    expect(await readDevice()).toBe(undefined);
  });

  it("derives a non-extractable wrapping key and zeroes the PRF bytes", async () => {
    const prf = fakePrf();
    const key = await deriveWrappingKey(prf, "unlock");
    expect(key.extractable).toBe(false);
    expect(key.usages).toEqual(["unwrapKey"]);
    expect(prf.every((b) => b === 0)).toBe(true);
    const enrolling = await deriveWrappingKey(fakePrf(), "enroll");
    expect([...enrolling.usages].sort()).toEqual(["unwrapKey", "wrapKey"]);
    await expect(deriveWrappingKey(new Uint8Array(31), "unlock")).rejects.toThrow("31 bytes");
  });

  it("erases both stores", async () => {
    await enrolled(fakePrf());
    await writeMirror({ highestVersion: 3, envelope: new Uint8Array(4), envelopeVersion: 3, createdAtMs: 1, interfaceLanguage: "en" });
    await eraseAll();
    expect(await readDevice()).toBe(undefined);
    expect(await readMirror()).toBe(undefined);
  });

  it("never lowers highestVersion or replaces a newer envelope in writeMirror (F-02)", async () => {
    await eraseAll();
    const env14 = new Uint8Array([14, 14, 14]);
    const env12 = new Uint8Array([12, 12]);
    const env15 = new Uint8Array([15, 15, 15, 15]);
    await writeMirror({ highestVersion: 14, envelope: env14, envelopeVersion: 14, createdAtMs: 1400, interfaceLanguage: "en" });
    // An older tab writing version 12 must not lower highestVersion or replace the v14 envelope.
    const afterStale = await writeMirror({
      highestVersion: 12,
      envelope: env12,
      envelopeVersion: 12,
      createdAtMs: 1200,
      interfaceLanguage: "fr",
    });
    expect(afterStale.highestVersion).toBe(14);
    expect(afterStale.envelopeVersion).toBe(14);
    expect(afterStale.envelope).toEqual(env14);
    expect(afterStale.interfaceLanguage).toBe("en");
    // Raising the floor without a newer envelope preserves the v14 envelope.
    const afterFloor = await writeMirror({
      highestVersion: 16,
      envelope: new Uint8Array(0),
      envelopeVersion: 0,
      createdAtMs: 0,
      interfaceLanguage: "",
    });
    expect(afterFloor.highestVersion).toBe(16);
    expect(afterFloor.envelopeVersion).toBe(14);
    expect(afterFloor.envelope).toEqual(env14);
    // Writing a newer envelope advances envelopeVersion while keeping the higher floor (16).
    const afterNewer = await writeMirror({
      highestVersion: 15,
      envelope: env15,
      envelopeVersion: 15,
      createdAtMs: 1500,
      interfaceLanguage: "de",
    });
    expect(afterNewer.highestVersion).toBe(16);
    expect(afterNewer.envelopeVersion).toBe(15);
    expect(afterNewer.envelope).toEqual(env15);
    expect(afterNewer.interfaceLanguage).toBe("de");
    const stored = await readMirror();
    expect(stored?.highestVersion).toBe(16);
    expect(stored?.envelopeVersion).toBe(15);
    // Equal-version writes must not overwrite the already-validated envelope of that version.
    const tampered = new Uint8Array([99, 99, 99, 99]);
    const afterEqual = await writeMirror({
      highestVersion: 15,
      envelope: tampered,
      envelopeVersion: 15,
      createdAtMs: 1501,
      interfaceLanguage: "fr",
    });
    expect(afterEqual.envelope).toEqual(env15);
    expect(afterEqual.interfaceLanguage).toBe("de");
    await eraseAll();
  });

  it("seals and opens the bearer token under the browser recipient key with bound AAD", async () => {
    const { keys } = await enrolled(fakePrf());
    const token = "A".repeat(42) + "E";
    const devId = "11111111-2222-4333-8444-5555555555aa";
    const instId = "22222222-3333-4444-8555-6666666666bb";
    const sealed = await sealBearerToken(keys.recipientPublicKey, token, devId, instId);
    expect(sealed.enc.length).toBe(65);
    expect(sealed.ciphertext.length).toBe(43 + 16);
    expect(await openBearerToken(keys, sealed, devId, instId)).toBe(token);
    // Swapping either deviceId or installationId fails AEAD verification.
    await expect(openBearerToken(keys, sealed, "99999999-2222-4333-8444-5555555555aa", instId)).rejects.toThrow();
    await expect(openBearerToken(keys, sealed, devId, "99999999-3333-4444-8555-6666666666bb")).rejects.toThrow();
    await eraseAll();
  });
});
