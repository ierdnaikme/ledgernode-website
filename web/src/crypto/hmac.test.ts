import pair from "../../../spec/vectors/pair-v1.json";
import { describe, expect, it } from "../test/runner";
import { ByteFormatError, base64urlDecode, hexToBytes } from "./bytes";
import { hmacSha256, hmacSha256Verify } from "./hmac";

const key = hexToBytes(pair.mac.pairing_secret_hex);
const input = hexToBytes(pair.mac.mac_input_hex);
const mac = base64urlDecode(pair.mac.confirmation_mac, 32);

describe("hmac", () => {
  it("matches RFC 4231 test case 2", async () => {
    const out = await hmacSha256(new TextEncoder().encode("Jefe"), new TextEncoder().encode("what do ya want for nothing?"));
    expect(Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });

  it("computes the pair-v1 confirmation MAC", async () => {
    expect(await hmacSha256(key, input)).toEqual(mac);
    expect(await hmacSha256Verify(key, mac, input)).toBe(true);
  });

  it("gives the pair-v1 verdict for every mac_check", async () => {
    for (const check of pair.mac_checks) {
      let code: string | undefined;
      try {
        // A MAC that is not canonical base64url of 32 bytes never reaches the comparison.
        const candidate = base64urlDecode(check.confirmation_mac, 32);
        code = (await hmacSha256Verify(key, candidate, input)) ? undefined : "pair.mac_mismatch";
      } catch (error) {
        if (!(error instanceof ByteFormatError)) {
          throw error;
        }
        code = "payload.bad_mac";
      }
      expect(code).toBe("code" in check.expect ? check.expect.code : undefined);
    }
  });

  it("rejects the MAC of every mutated pair", async () => {
    for (const mutation of pair.mac_mutations) {
      const other = base64urlDecode(mutation.confirmation_mac, 32);
      expect(await hmacSha256Verify(key, other, input)).toBe(false);
    }
  });

  it("fails on a one-bit flip in the MAC, the input or the key", async () => {
    for (let i = 0; i < mac.length; i++) {
      const flipped = mac.slice();
      flipped[i] = flipped[i]! ^ (1 << (i % 8));
      expect(await hmacSha256Verify(key, flipped, input)).toBe(false);
    }
    for (let i = 0; i < input.length; i += 7) {
      const flipped = input.slice();
      flipped[i] = flipped[i]! ^ (1 << (i % 8));
      expect(await hmacSha256Verify(key, mac, flipped)).toBe(false);
    }
    for (let i = 0; i < key.length; i += 3) {
      const flipped = key.slice();
      flipped[i] = flipped[i]! ^ (1 << (i % 8));
      expect(await hmacSha256Verify(flipped, mac, input)).toBe(false);
    }
  });

  it("treats a MAC of another length as a mismatch", async () => {
    expect(await hmacSha256Verify(key, mac.slice(0, 31), input)).toBe(false);
    expect(await hmacSha256Verify(key, new Uint8Array(0), input)).toBe(false);
  });
});
