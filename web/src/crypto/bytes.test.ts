import { describe, expect, it } from "../test/runner";
import {
  ByteFormatError,
  base64urlDecode,
  base64urlEncode,
  bytesToHex,
  concat,
  equalBytes,
  frame,
  hexToBytes,
  requireLength,
  uint32be,
  utf8,
} from "./bytes";

function rejects(text: string, length?: number): boolean {
  try {
    base64urlDecode(text, length);
  } catch (error) {
    return error instanceof ByteFormatError;
  }

  return false;
}

describe("base64url", () => {
  it("matches the RFC 4648 test vectors, unpadded", () => {
    const cases: [string, string][] = [["", ""], ["f", "Zg"], ["fo", "Zm8"], ["foo", "Zm9v"], ["foob", "Zm9vYg"], ["fooba", "Zm9vYmE"], ["foobar", "Zm9vYmFy"]];
    for (const [plain, encoded] of cases) {
      expect(base64urlEncode(utf8(plain))).toBe(encoded);
      expect(new TextDecoder().decode(base64urlDecode(encoded))).toBe(plain);
    }
  });

  it("uses the URL-safe alphabet and round-trips every byte value", () => {
    const all = new Uint8Array(256).map((_, i) => i);
    const text = base64urlEncode(all);
    expect(/^[A-Za-z0-9_-]+$/.test(text)).toBe(true);
    expect(bytesToHex(base64urlDecode(text))).toBe(bytesToHex(all));
    expect(base64urlEncode(Uint8Array.of(0xfb, 0xff, 0xbf))).toBe("-_-_");
  });

  it("rejects padding, the standard alphabet, whitespace, bad lengths and trailing bits", () => {
    expect(rejects("Zg==")).toBe(true);
    expect(rejects("Zm8=")).toBe(true);
    expect(rejects("+/+/")).toBe(true);
    expect(rejects("Zm9v ")).toBe(true);
    expect(rejects("Zm9v\n")).toBe(true);
    expect(rejects("Z")).toBe(true);
    expect(rejects("Zm9vY")).toBe(true);
    // "Zh" decodes to 0x66 with non-zero trailing bits; "Zg" is the canonical form.
    expect(rejects("Zh")).toBe(true);
    expect(rejects("Zm9")).toBe(true);
    expect(rejects("Zm8")).toBe(false);
    expect(rejects("Zm_")).toBe(true);
    expect(rejects("é")).toBe(true);
  });

  it("checks the expected length", () => {
    expect(rejects("Zm9v", 3)).toBe(false);
    expect(rejects("Zm9v", 4)).toBe(true);
  });
});

describe("hex, framing and helpers", () => {
  it("reads and writes lowercase hex", () => {
    expect(bytesToHex(hexToBytes("00ff10"))).toBe("00ff10");
    expect(() => hexToBytes("0F")).toThrow("hex:");
    expect(() => hexToBytes("abc")).toThrow("hex:");
    expect(() => hexToBytes("zz")).toThrow("hex:");
  });

  it("frames with a four-byte big-endian length", () => {
    expect(bytesToHex(frame(utf8("abc")))).toBe("00000003616263");
    expect(bytesToHex(frame(new Uint8Array(0)))).toBe("00000000");
    expect(bytesToHex(uint32be(0x01020304))).toBe("01020304");
    expect(() => uint32be(-1)).toThrow("uint32:");
    expect(() => uint32be(2 ** 32)).toThrow("uint32:");
  });

  it("concatenates, compares and checks lengths", () => {
    expect(bytesToHex(concat(Uint8Array.of(1), new Uint8Array(0), Uint8Array.of(2, 3)))).toBe("010203");
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true);
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1))).toBe(false);
    expect(() => requireLength(Uint8Array.of(1), 2, "x")).toThrow("expected 2 bytes");
  });
});
