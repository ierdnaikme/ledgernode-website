import envelopes from "../../../spec/vectors/envelope-v1.json";
import keys from "../../../spec/vectors/keys.json";
import mirror11 from "../../../spec/vectors/mirror-1.1.json";
import reportVectors from "../../../spec/vectors/reports-v1.json";
import { type Bytes, base64urlDecode, base64urlEncode, concat, hexToBytes, uint32be, utf8 } from "../crypto/bytes";
import { importP256PrivateKey, seal } from "../crypto/hpke";
import { runReport } from "../reports/run";
import { type Header, contentAad, domainKey, encodeHeader, keyId, keyWrapAad, signedBytes } from "../spec/envelope";
import { describe, expect, it } from "../test/runner";
import { MirrorClient, MirrorError } from "./client";
import type { IngestState, Session } from "./open";

// The end-to-end path: every envelope vector goes through the worker pipeline (steps 1 to 10,
// content validation, the SQLite load and the anchors) and must give exactly its code.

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
    header?: { version: number; mirror_schema_minor: number; created_at_ms: number };
    row_counts?: Record<string, number>;
  };
}

const cases = envelopes.cases as VectorCase[];
const byName = new Map(cases.map((c) => [c.name, c]));
const client = new MirrorClient();

function envelopeOf(c: VectorCase): Bytes {
  if (c.envelope_hex !== undefined) {
    return hexToBytes(c.envelope_hex);
  }

  return c.envelope_of === undefined ? new Uint8Array(0) : envelopeOf(byName.get(c.envelope_of)!);
}

/** The session a vector reader holds. The private scalar is imported non-extractable on this side. */
async function sessionFor(c: VectorCase): Promise<Session> {
  const recipient = keys.browsers[c.reader.identity.browser_key].recipient;
  const publicKey = base64urlDecode(recipient.public_key, 65);

  return {
    pins: {
      installationId: c.reader.pins.installation_id,
      phoneSigningPublicKey: base64urlDecode(c.reader.pins.phone_signing_public_key, 65),
    },
    deviceId: c.reader.identity.device_id,
    recipientKey: await importP256PrivateKey(hexToBytes(recipient.private_scalar_hex), publicKey, "ECDH", ["deriveBits"]),
    recipientPublicKey: publicKey,
    readerMinor: c.reader.supported_minor,
  };
}

function stateFor(c: VectorCase): IngestState {
  const cached = c.reader.state.cached_envelope_case;

  return {
    highestVersion: c.reader.state.highest_version,
    cached: cached === undefined ? undefined : envelopeOf(byName.get(cached)!),
  };
}

describe("envelope-v1 through the worker pipeline", () => {
  for (const c of cases) {
    it(c.name, async () => {
      await client.installSession(await sessionFor(c));
      const state = stateFor(c);
      let code: string | undefined;
      let failure: MirrorError | undefined;
      let result;
      try {
        result = await client.ingest(envelopeOf(c), state);
      } catch (error) {
        if (!(error instanceof MirrorError)) {
          throw error;
        }
        failure = error;
        code = error.code;
      }
      expect(code).toBe(c.expect.ok ? undefined : c.expect.code);
      if (!c.expect.ok) {
        // From step 5 on, the failure reports the highest version to store; before it, none.
        const beforeStep5 = /^(envelope|header)\.|^signature\./.test(c.expect.code!);
        expect(failure!.highestVersion === undefined).toBe(beforeStep5);
        return;
      }
      const want = c.expect;
      expect(result!.version).toBe(want.header!.version);
      expect(result!.createdAtMs).toBe(want.header!.created_at_ms);
      expect(result!.minor).toBe(want.header!.mirror_schema_minor);
      expect(result!.noOp).toBe(want.no_op === true);
      expect(result!.highestVersion).toBe(want.header!.version);
      if (result!.noOp) {
        return;
      }
      expect(result!.rowCounts).toEqual(want.row_counts);
      // The fixtures' anchors are consistent, so a clean mirror has no banner.
      expect(result!.mismatches).toEqual([]);
      // The database holds what the envelope carried.
      for (const [table, rows] of Object.entries(want.row_counts!)) {
        expect(Number((await client.query(`SELECT count(*) FROM ${table}`)).rows[0]?.[0])).toBe(rows);
      }
    });
  }
});

describe("worker session", () => {
  it("refuses an ingest before a session is installed", async () => {
    const fresh = new MirrorClient();
    let message = "";
    try {
      await fresh.ingest(envelopeOf(byName.get("small-v5")!), { highestVersion: 0 });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("no session");
    fresh.terminate();
  });

  it("refuses an extractable recipient key", async () => {
    const c = byName.get("small-v5")!;
    const recipient = keys.browsers.A.recipient;
    const publicKey = base64urlDecode(recipient.public_key, 65);
    const jwk = {
      kty: "EC",
      crv: "P-256",
      d: base64urlEncode(hexToBytes(recipient.private_scalar_hex)),
      x: base64urlEncode(publicKey.subarray(1, 33)),
      y: base64urlEncode(publicKey.subarray(33, 65)),
    };
    const extractable = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const session = { ...(await sessionFor(c)), recipientKey: extractable };
    let message = "";
    try {
      await client.installSession(session);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("non-extractable");
  });
});

describe("worker pipeline timings", () => {
  it("reports every step for valid-1.1-two-recipients", async () => {
    const c = byName.get("valid-1.1-two-recipients")!;
    await client.installSession(await sessionFor(c));
    const result = await client.ingest(envelopeOf(c), stateFor(c));
    const names = ["split", "header", "supported", "pins", "signature", "version", "unwrap", "decrypt", "inflate", "validate", "load", "anchors"];
    for (const name of names) {
      expect(typeof result.timings[`${name}Ms`]).toBe("number");
    }
    expect(typeof result.timings.totalMs).toBe("number");
    // For the milestone report: read from globalThis.__lnwebIngestTimings.
    (globalThis as { __lnwebIngestTimings?: unknown }).__lnwebIngestTimings = result.timings;
    expect(result.timings.totalMs! < 2000).toBe(true);
  });
});

// ---- A failed ingest keeps the previous mirror ----

/** Builds an envelope the vector phone signed, for browser A alone, with the given content text. */
async function signedEnvelope(contentText: string, version: number): Promise<Bytes> {
  const phone = keys.phone.signing;
  const phonePublic = base64urlDecode(phone.public_key, 65);
  const recipientPublic = base64urlDecode(keys.browsers.A.recipient.public_key, 65);
  const content = utf8(contentText);
  const packer = new CompressionStream("deflate-raw");
  const writer = packer.writable.getWriter();
  void writer.write(content).then(() => writer.close());
  const compressed = new Uint8Array(await new Response(packer.readable).arrayBuffer());

  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const bare: Header = {
    contentLength: content.length,
    createdAtMs: 1790000002000,
    installationId: keys.installation_id,
    schemaMajor: 1,
    schemaMinor: 1,
    nonce,
    phoneSigningKeyId: await keyId(phonePublic),
    protocol: "ln-web-mirror",
    recipients: [],
    v: 1,
    version,
  };
  const recipientId = await keyId(recipientPublic);
  const wrapped = await seal(recipientPublic, utf8(domainKey), keyWrapAad(bare, recipientId), contentKey);
  const header: Header = {
    ...bare,
    recipients: [{ browserDeviceId: keys.browsers.A.device_id, browserRecipientKeyId: recipientId, enc: wrapped.enc, wrappedKey: wrapped.ciphertext }],
  };
  const headerBytes = utf8(encodeHeader(header));
  const aesKey = await crypto.subtle.importKey("raw", contentKey, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: contentAad(headerBytes), tagLength: 128 }, aesKey, compressed),
  );
  const body = concat(utf8("LNWEBMV1"), uint32be(headerBytes.length), headerBytes, uint32be(ciphertext.length), ciphertext);
  const signingKey = await importP256PrivateKey(hexToBytes(phone.private_scalar_hex), phonePublic, "ECDSA", ["sign"]);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, signedBytes(concat(body, new Uint8Array(64)))),
  );

  return concat(body, signature);
}

describe("a failed ingest keeps the previous mirror", () => {
  const first = byName.get("valid-1.1-two-recipients")!;
  const accountsVector = reportVectors.cases.find((c) => c.name === "account-balances-all")!;

  async function freshClient(): Promise<MirrorClient> {
    const own = new MirrorClient();
    await own.installSession(await sessionFor(first));
    await own.ingest(envelopeOf(first), stateFor(first));

    return own;
  }

  async function stillShowsTheFixture(own: MirrorClient): Promise<void> {
    expect(Number((await own.query("SELECT count(*) FROM transactions")).rows[0]?.[0])).toBe(215);
    const balances = await runReport(own, "accountBalances", { includeArchived: true });
    expect(JSON.stringify(balances)).toBe(JSON.stringify(accountsVector.expected));
  }

  async function failure(own: MirrorClient, envelope: Bytes, state: IngestState): Promise<MirrorError> {
    try {
      await own.ingest(envelope, state);
    } catch (error) {
      if (error instanceof MirrorError) {
        return error;
      }
      throw error;
    }
    throw new Error("the ingest succeeded");
  }

  it("keeps the fixture when a validly signed snapshot breaks a constraint", async () => {
    const own = await freshClient();
    const broken = structuredClone(mirror11.content);
    broken.tables.categories[0]!.name = ""; // CHECK (length(name) > 0)
    const error = await failure(own, await signedEnvelope(JSON.stringify(broken), 3), { highestVersion: 2, cached: envelopeOf(first) });
    expect(error.code).toBe("mirror.constraint");
    expect(error.table).toBe("categories");
    expect(error.row).toBe(0);
    expect(error.highestVersion).toBe(3);
    await stillShowsTheFixture(own);

    // The staged database is gone: a good snapshot afterwards loads and replaces the mirror.
    const good = await own.ingest(await signedEnvelope(JSON.stringify(mirror11.content), 4), { highestVersion: 3 });
    expect(good.noOp).toBe(false);
    expect(good.version).toBe(4);
    await stillShowsTheFixture(own);
    own.terminate();
  });

  it("keeps the fixture when a foreign key is broken", async () => {
    const own = await freshClient();
    const broken = structuredClone(mirror11.content);
    broken.tables.transactions[3]!.category_id = "NO-SUCH-CATEGORY";
    const error = await failure(own, await signedEnvelope(JSON.stringify(broken), 3), { highestVersion: 2, cached: envelopeOf(first) });
    expect(error.code).toBe("mirror.constraint");
    expect(error.table).toBe("transactions");
    await stillShowsTheFixture(own);
    own.terminate();
  });

  it("keeps the fixture when the content fails validation (mirror.malformed)", async () => {
    const own = await freshClient();
    const error = await failure(own, envelopeOf(byName.get("content-not-an-object")!), { highestVersion: 0 });
    expect(error.code).toBe("mirror.malformed");
    await stillShowsTheFixture(own);
    own.terminate();
  });

  it("keeps the fixture when the signature fails (a failure before the load)", async () => {
    const own = await freshClient();
    const error = await failure(own, envelopeOf(byName.get("signature-byte-flipped")!), { highestVersion: 0 });
    expect(error.code).toBe("signature.invalid");
    await stillShowsTheFixture(own);
    own.terminate();
  });
});
