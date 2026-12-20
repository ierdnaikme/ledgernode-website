import envelopes from "../../../spec/vectors/envelope-v1.json";
import keys from "../../../spec/vectors/keys.json";
import mirror10 from "../../../spec/vectors/mirror-1.0.json";
import mirror11 from "../../../spec/vectors/mirror-1.1.json";
import { type Bytes, base64urlDecode, hexToBytes } from "../crypto/bytes";
import { importP256PrivateKey } from "../crypto/hpke";
import { describe, expect, it } from "../test/runner";
import { type Header, type OpenResult, type Pins, type Self, type State, encodeHeader, openEnvelope, parseHeader, splitEnvelope } from "./envelope";
import { parseMirror } from "./mirror";

interface VectorCase {
  name: string;
  envelope_hex?: string;
  envelope_of?: string;
  reader: {
    pins: { installation_id: string; phone_signing_public_key: string };
    identity: { browser_key: "A" | "B" | "C"; device_id: string };
    state: { highest_version: number; cached_envelope_case?: string };
    supported_minor: number;
  };
  expect: {
    ok: boolean;
    code?: string;
    no_op?: boolean;
    header?: {
      version: number;
      mirror_schema_minor: number;
      created_at_ms: number;
      content_length: number;
      recipient_device_ids: string[];
    };
    content?: string;
    row_counts?: Record<string, number>;
  };
}

const cases = envelopes.cases as VectorCase[];
const byName = new Map(cases.map((c) => [c.name, c]));

/** The envelope bytes of a case, following envelope_of. */
function envelopeOf(c: VectorCase): Bytes {
  if (c.envelope_hex !== undefined) {
    return hexToBytes(c.envelope_hex);
  }
  if (c.envelope_of !== undefined) {
    return envelopeOf(byName.get(c.envelope_of)!);
  }

  return new Uint8Array(0);
}

async function selfFor(c: VectorCase): Promise<Self> {
  const recipient = keys.browsers[c.reader.identity.browser_key].recipient;
  const publicKey = base64urlDecode(recipient.public_key, 65);

  return {
    deviceId: c.reader.identity.device_id,
    recipientKey: await importP256PrivateKey(hexToBytes(recipient.private_scalar_hex), publicKey, "ECDH", ["deriveBits"]),
    recipientPublicKey: publicKey,
  };
}

function stateFor(c: VectorCase): State {
  const cachedCase = c.reader.state.cached_envelope_case;

  return {
    highestVersion: c.reader.state.highest_version,
    cached: cachedCase === undefined ? undefined : envelopeOf(byName.get(cachedCase)!),
  };
}

function pinsFor(c: VectorCase): Pins {
  return {
    installationId: c.reader.pins.installation_id,
    phoneSigningPublicKey: base64urlDecode(c.reader.pins.phone_signing_public_key, 65),
  };
}

/** The expected content: base_content, or a mirror-*.json fixture. */
function expectedContent(name: string): unknown {
  switch (name) {
    case "base_content":
      return envelopes.base_content;
    case "mirror-1.0.json":
      return mirror10.content;
    case "mirror-1.1.json":
      return mirror11.content;
    default:
      throw new Error(`unknown content ${name}`);
  }
}

/** Steps 1 to 11 for a case: the code of the first failure, or undefined, plus the result. */
async function runCase(c: VectorCase): Promise<{ code: string | undefined; result: OpenResult; rowCounts?: Record<string, number> }> {
  const result = await openEnvelope(envelopeOf(c), pinsFor(c), await selfFor(c), stateFor(c));
  if (!result.ok) {
    return { code: result.error.code, result };
  }
  if (result.noOp) {
    return { code: undefined, result };
  }
  try {
    const mirror = parseMirror(result.content, result.header.schemaMinor, c.reader.supported_minor);
    const rowCounts: Record<string, number> = {};
    for (const [table, rows] of Object.entries(mirror.tables)) {
      rowCounts[table] = rows.length;
    }

    return { code: undefined, result, rowCounts };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === undefined) {
      throw error;
    }

    return { code, result };
  }
}

describe("envelope-v1 cases, steps 1 to 11", () => {
  expect(cases.length).toBe(99);
  for (const c of cases) {
    it(c.name, async () => {
      const { code, result, rowCounts } = await runCase(c);
      expect(code).toBe(c.expect.ok ? undefined : c.expect.code);
      if (!c.expect.ok) {
        return;
      }
      if (!result.ok) {
        throw new Error("unreachable");
      }
      const want = c.expect.header!;
      expect(result.header.version).toBe(want.version);
      expect(result.header.schemaMinor).toBe(want.mirror_schema_minor);
      expect(result.header.createdAtMs).toBe(want.created_at_ms);
      expect(result.header.contentLength).toBe(want.content_length);
      expect(result.header.recipients.map((r) => r.browserDeviceId)).toEqual(want.recipient_device_ids);
      expect(result.noOp).toBe(c.expect.no_op === true);
      if (c.expect.no_op) {
        return;
      }
      expect(rowCounts).toEqual(c.expect.row_counts);
      if (result.noOp) {
        throw new Error("unreachable");
      }
      // The inflated bytes parse to exactly the fixture. JSON.parse is fine here: this compares values.
      // A case without content carries members the reader ignores, so only its row counts are compared.
      if (c.expect.content !== undefined) {
        expect(JSON.parse(new TextDecoder().decode(result.content))).toEqual(expectedContent(c.expect.content));
      }
    });
  }
});

describe("envelope results after step 5", () => {
  // The browser stores the highest version seen once step 5 has passed, whatever happens later.
  const names = ["recipient-open-failed-wrapped-key-flipped", "content-open-failed-tag-flipped", "length-one-byte-short", "version-replay", "version-rollback", "recipient-missing-not-a-recipient"];

  for (const name of names) {
    it(`${name} still reports the header`, async () => {
      const { result } = await runCase(byName.get(name)!);
      if (result.ok) {
        throw new Error("the case succeeded");
      }
      expect(result.header !== undefined).toBe(true);
      expect(result.header!.version >= 1).toBe(true);
    });
  }

  it("reports no header when a step before 5 fails", async () => {
    for (const name of ["envelope-wrong-magic", "header-whitespace", "header-v-two", "header-wrong-installation", "signature-byte-flipped"]) {
      const { result } = await runCase(byName.get(name)!);
      if (result.ok) {
        throw new Error(`${name} succeeded`);
      }
      expect(result.header).toBe(undefined);
    }
  });
});

describe("envelope header", () => {
  const small = byName.get("small-v5")!;
  const parts = splitEnvelope(envelopeOf(small));

  it("re-encodes a parsed header to the exact received bytes", () => {
    const header: Header = parseHeader(parts.header);
    expect(encodeHeader(header)).toBe(new TextDecoder().decode(parts.header));
  });

  it("splits the layout and checks the lengths", () => {
    const env = envelopeOf(small);
    expect(parts.signature.length).toBe(64);
    expect(8 + 4 + parts.header.length + 4 + parts.ciphertext.length + 64).toBe(env.length);
  });
});
