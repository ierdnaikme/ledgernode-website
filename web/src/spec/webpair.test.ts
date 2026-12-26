import claim from "../../../spec/vectors/claim-v1.json";
import pair from "../../../spec/vectors/pair-v1.json";
import { base64urlDecode, bytesToHex } from "../crypto/bytes";
import { describe, expect, it } from "../test/runner";
import { SpecError } from "./errors";
import {
  type ParseOptions,
  canonicalBrowser,
  canonicalPhone,
  checkPinnedOrigin,
  confirmationMac,
  encodeClaimQr,
  encodePairStartRequest,
  encodePairingQr,
  macInput,
  parseClaimQr,
  parseClaimRequest,
  parseCompleteRequest,
  parsePairStartRequest,
  parsePairingQr,
  parsePhonePayload,
  parseStatusAnswer,
  validLabel,
  validOrigin,
  validUuid,
  verifyConfirmationMac,
} from "./webpair";

interface PayloadCase {
  name: string;
  kind: string;
  input: string;
  options?: { allow_loopback_origin?: boolean };
  expect: { ok: boolean; code?: string; fields?: unknown };
}

function parseOf(kind: string, input: string, options: ParseOptions): unknown {
  switch (kind) {
    case "claim_qr":
      return parseClaimQr(input, options);
    case "claim_request":
      return parseClaimRequest(input);
    case "pairing_qr":
      return parsePairingQr(input, options);
    case "pair_start_request":
      return parsePairStartRequest(input);
    case "phone_payload":
      return parsePhonePayload(input);
    case "complete_request":
      return parseCompleteRequest(input);
    case "status_answer":
      return parseStatusAnswer(input);
    default:
      throw new Error(`unknown kind ${kind}`);
  }
}

/** Runs one vector case and returns the code (or undefined) and the parsed fields. */
function run(c: PayloadCase): { code: string | undefined; fields: unknown } {
  const options: ParseOptions = { allowLoopbackOrigin: c.options?.allow_loopback_origin === true };
  try {
    return { code: undefined, fields: JSON.parse(JSON.stringify(parseOf(c.kind, c.input, options))) };
  } catch (error) {
    if (error instanceof SpecError) {
      return { code: error.code, fields: undefined };
    }
    throw error;
  }
}

function sweep(cases: PayloadCase[]): void {
  for (const c of cases) {
    it(c.name, () => {
      const got = run(c);
      expect(got.code).toBe(c.expect.ok ? undefined : c.expect.code);
      if (c.expect.ok) {
        // Fields are the parsed members except v and protocol, which the parsers drop.
        expect(got.fields).toEqual(c.expect.fields);
      }
    });
  }
}

describe("claim-v1 cases", () => {
  expect(claim.cases.length >= 20).toBe(true);
  sweep(claim.cases as PayloadCase[]);
});

describe("pair-v1 payload cases", () => {
  expect(pair.cases.length >= 150).toBe(true);
  sweep(pair.cases as PayloadCase[]);
});

describe("webpair canonical encodings", () => {
  const valid = (kind: string) => (pair.cases as PayloadCase[]).find((c) => c.kind === kind && c.expect.ok && !c.options);

  it("re-encodes the valid pairing QR, claim QR and pair start request to their exact input", () => {
    const qr = valid("pairing_qr")!;
    expect(encodePairingQr(parsePairingQr(qr.input))).toBe(qr.input);
    const start = valid("pair_start_request")!;
    expect(encodePairStartRequest(parsePairStartRequest(start.input))).toBe(start.input);
    const claimQr = (claim.cases as PayloadCase[]).find((c) => c.kind === "claim_qr" && c.expect.ok && !c.options)!;
    expect(encodeClaimQr(parseClaimQr(claimQr.input))).toBe(claimQr.input);
  });

  it("escapes a label with a quote or a backslash, which stays parseable", () => {
    const start = parsePairStartRequest(valid("pair_start_request")!.input);
    const text = encodePairStartRequest({ ...start, browser_label: 'a"b\\c' });
    expect(parsePairStartRequest(text).browser_label).toBe('a"b\\c');
  });
});

describe("webpair field rules", () => {
  it("checks UUIDs, labels and origins", () => {
    expect(validUuid("11111111-2222-4333-8444-5555555555aa")).toBe(true);
    expect(validUuid("11111111-2222-4333-8444-5555555555AA")).toBe(false);
    expect(validLabel("Safari on Mac")).toBe(true);
    expect(validLabel(" Safari")).toBe(false);
    expect(validLabel("Safari ")).toBe(false);
    expect(validLabel("")).toBe(false);
    expect(validLabel("a".repeat(65))).toBe(false);
    expect(validLabel("café")).toBe(false);
    for (const origin of ["https://ln-web.example.ts.net", "https://a.b"]) {
      expect(validOrigin(origin, false)).toBe(true);
    }
    for (const origin of ["https://localhost", "https://a.b/", "https://a.b:8443", "https://A.b", "http://a.b", "https://a.b.", "https://-a.b", "https://u@a.b", "https://a..b", "https://1.2.3.4", "https://100.101.102.103", "https://a.1b"]) {
      expect(validOrigin(origin, false)).toBe(false);
    }
    expect(validOrigin("http://localhost:8080", false)).toBe(false);
    expect(validOrigin("http://localhost:8080", true)).toBe(true);
    expect(validOrigin("http://127.0.0.1:65535", true)).toBe(true);
    expect(validOrigin("http://127.0.0.1:65536", true)).toBe(false);
    expect(validOrigin("http://localhost:0", true)).toBe(false);
    expect(validOrigin("http://localhost:08", true)).toBe(false);
    expect(validOrigin("http://localhost", true)).toBe(false);
  });

  it("refuses a payload over 16 KiB and invalid UTF-8", () => {
    const padded = `{"state":"waiting","x":"${"a".repeat(16 * 1024)}"}`;
    expect(() => parseStatusAnswer(padded)).toThrow("payload.malformed");
    expect(() => parseStatusAnswer(Uint8Array.of(0x7b, 0xff, 0x7d))).toThrow("payload.malformed");
    expect(parseStatusAnswer(new TextEncoder().encode('{"state":"waiting"}'))).toEqual({ state: "waiting" });
  });
});

describe("webpair confirmation MAC", () => {
  const qr = parsePairingQr(pair.mac.pairing_qr);
  const phone = parsePhonePayload(pair.mac.phone_payload);

  it("builds the canonical encodings and the MAC input of the known answer", () => {
    expect(bytesToHex(canonicalBrowser(qr))).toBe(pair.mac.canonical_browser_hex);
    expect(bytesToHex(canonicalPhone(phone))).toBe(pair.mac.canonical_phone_hex);
    expect(bytesToHex(macInput(qr, phone))).toBe(pair.mac.mac_input_hex);
  });

  it("computes and verifies the confirmation MAC", async () => {
    expect(await confirmationMac(qr, phone)).toEqual(base64urlDecode(pair.mac.confirmation_mac, 32));
    await verifyConfirmationMac(qr, phone, pair.mac.confirmation_mac);
  });

  it("gives the code of every mac_check", async () => {
    for (const check of pair.mac_checks) {
      const pairQr = parsePairingQr(check.pairing_qr);
      const pairPhone = parsePhonePayload(check.phone_payload);
      let code: string | undefined;
      try {
        await verifyConfirmationMac(pairQr, pairPhone, check.confirmation_mac);
      } catch (error) {
        if (!(error instanceof SpecError)) {
          throw error;
        }
        code = error.code;
      }
      expect(code).toBe(check.expect.ok ? undefined : (check.expect as { code: string }).code);
    }
  });

  it("rejects the MAC of every field mutation, and the mutated pair has its own MAC", async () => {
    for (const mutation of pair.mac_mutations) {
      const mutatedQr = parsePairingQr(mutation.pairing_qr, { allowLoopbackOrigin: true });
      const mutatedPhone = parsePhonePayload(mutation.phone_payload);
      expect(await confirmationMac(mutatedQr, mutatedPhone)).toEqual(base64urlDecode(mutation.confirmation_mac, 32));
      let code: string | undefined;
      try {
        await verifyConfirmationMac(mutatedQr, mutatedPhone, pair.mac.confirmation_mac);
      } catch (error) {
        code = error instanceof SpecError ? error.code : undefined;
      }
      if (code !== "pair.mac_mismatch") {
        throw new Error(`${mutation.name}: the base MAC verified (${code})`);
      }
    }
  });

  it("checks the pinned origin", () => {
    for (const check of pair.origin_checks) {
      const parsed = parsePairingQr(check.pairing_qr);
      let code: string | undefined;
      try {
        checkPinnedOrigin(check.pinned_origin, parsed.origin);
      } catch (error) {
        code = error instanceof SpecError ? error.code : undefined;
      }
      expect(code).toBe(check.expect.ok ? undefined : (check.expect as { code: string }).code);
    }
  });
});
