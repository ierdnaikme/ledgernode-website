import inbox from "../../../spec/vectors/inbox-v1.json";
import keys from "../../../spec/vectors/keys.json";
import { type Bytes, base64urlDecode, bytesToHex, concat, hexToBytes, utf8 } from "../crypto/bytes";
import { ecdsaSign, ecdsaVerify } from "../crypto/ecdsa";
import { importP256PrivateKey, open as hpkeOpen, seal } from "../crypto/hpke";
import { describe, expect, it } from "../test/runner";
import { SpecError } from "./errors";
import {
  type ItemBrowser,
  assembleItem,
  buildItem,
  domainInfo,
  domainOutboxInfo,
  encodeItemHeader,
  itemAad,
  openItem,
  outboxAad,
  parseItemHeader,
  signedItemBytes,
  splitItem,
  verifyItem,
} from "./inbox";
import { decodeProposal, encodeProposal, type Proposal } from "./proposal";

interface Case {
  name: string;
  item_hex: string;
  posted_by: string;
  expect: { ok: boolean; step?: number; code?: string; header?: { item_id: string; browser_device_id: string; created_at_ms: number }; proposal?: string };
  server: { catches: boolean; code?: string };
  intermediates?: {
    browser: "A" | "B" | "C";
    ephemeral_private_scalar_hex: string;
    header_text: string;
    hpke_enc_hex: string;
    hpke_aad_hex: string;
    hpke_info_hex: string;
    hpke_plaintext_hex: string;
    ciphertext_hex: string;
    signed_bytes_hex: string;
    signature_hex: string;
  };
}

interface Outbox {
  name: string;
  browser: "A" | "B";
  item_id: string;
  installation_id: string;
  skR_hex: string;
  pkR_hex: string;
  skE_hex: string;
  enc_hex: string;
  info_hex: string;
  aad_hex: string;
  plaintext_hex: string;
  ciphertext_hex: string;
}

const cases = inbox.cases as Case[];
const outboxCases = inbox.outbox_cases as Outbox[];
const pins = {
  installationId: inbox.reader.installation_id,
  phoneInboxPublicKey: base64urlDecode(inbox.reader.phone_inbox_public_key, 65),
};

function browserList(list: { browser_key: string; device_id: string; signing_public_key: string }[]): Map<string, ItemBrowser> {
  return new Map(list.map((b) => [b.device_id, { deviceId: b.device_id, signingPublicKey: base64urlDecode(b.signing_public_key, 65) }]));
}

const paired = browserList(inbox.reader.paired_browsers);
const registered = new Map(inbox.server.registered_browsers.map((b) => [b.browser_key, b]));

const inboxKey = (): Promise<CryptoKey> =>
  importP256PrivateKey(hexToBytes(keys.phone.inbox.private_scalar_hex), pins.phoneInboxPublicKey, "ECDH", ["deriveBits"]);

function signingKeyOf(name: "A" | "B" | "C"): Promise<CryptoKey> {
  const signing = keys.browsers[name].signing;

  return importP256PrivateKey(hexToBytes(signing.private_scalar_hex), base64urlDecode(signing.public_key, 65), "ECDSA", ["sign"]);
}

const publicKeyOf = (name: "A" | "B" | "C"): Bytes => base64urlDecode(keys.browsers[name].signing.public_key, 65);

async function codeOf(run: () => Promise<unknown> | unknown): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SpecError) {
      return error.code;
    }
    throw error;
  }

  return undefined;
}

describe("inbox-v1 items, as the phone reads them", () => {
  it("has the volume the plan asks for", () => {
    expect(cases.length >= 60).toBe(true);
    expect(cases.filter((c) => c.expect.ok).length >= 5).toBe(true);
    expect(outboxCases.length).toBe(2);
  });

  for (const c of cases) {
    it(`${c.name} (phone)`, async () => {
      const opened = await openItem(hexToBytes(c.item_hex), pins, (id) => paired.get(id), await inboxKey());
      let code: string | undefined;
      if (opened.ok) {
        // Step 7.
        code = await codeOf(() => decodeProposal(opened.proposal));
        if (code === undefined) {
          expect(opened.header.itemId).toBe(c.expect.header!.item_id);
          expect(opened.header.browserDeviceId).toBe(c.expect.header!.browser_device_id);
          expect(opened.header.createdAtMs).toBe(c.expect.header!.created_at_ms);
          expect(new TextDecoder().decode(opened.proposal)).toBe(c.expect.proposal);
        }
      } else {
        code = opened.error.code;
        // The header is set once step 5 has passed.
        expect(opened.header !== undefined).toBe(c.expect.step !== undefined && c.expect.step >= 6);
      }
      expect(code).toBe(c.expect.code);
    });
  }
});

describe("inbox-v1 items, as the server reads them (steps 1 to 5)", () => {
  for (const c of cases) {
    it(`${c.name} (server, posted by ${c.posted_by})`, async () => {
      const sender = registered.get(c.posted_by)!;
      const browsers = browserList([sender]);
      const code = await codeOf(() => verifyItem(hexToBytes(c.item_hex), pins, (id) => browsers.get(id)));
      expect(code).toBe(c.server.catches ? c.server.code : undefined);
    });
  }

  it("catches both sides: some items only the phone refuses, some only the server", () => {
    expect(cases.filter((c) => !c.server.catches && !c.expect.ok).length >= 10).toBe(true);
    expect(cases.filter((c) => c.server.catches && c.expect.ok).length >= 1).toBe(true);
  });
});

describe("inbox items built by the browser", () => {
  for (const c of cases.filter((x) => x.intermediates)) {
    it(`rebuilds ${c.name} from its fixed ephemeral key`, async () => {
      const m = c.intermediates!;
      const vector = hexToBytes(c.item_hex);
      const built = await buildItem({
        installationId: pins.installationId,
        itemId: c.expect.header!.item_id,
        browserDeviceId: c.expect.header!.browser_device_id,
        createdAtMs: c.expect.header!.created_at_ms,
        phoneInboxPublicKey: pins.phoneInboxPublicKey,
        signingKey: await signingKeyOf(m.browser),
        signingPublicKey: publicKeyOf(m.browser),
        proposal: hexToBytes(m.hpke_plaintext_hex),
        ephemeral: { privateKey: hexToBytes(m.ephemeral_private_scalar_hex), publicKey: hexToBytes(m.hpke_enc_hex) },
      });
      // Everything but the signature equals the vector's bytes. WebCrypto's ECDSA is randomized, so
      // the signature differs; it verifies, and so does the vector's.
      expect(built.length).toBe(vector.length);
      expect(bytesToHex(built.subarray(0, built.length - 64))).toBe(bytesToHex(vector.subarray(0, vector.length - 64)));
      const parts = splitItem(built);
      expect(new TextDecoder().decode(parts.header)).toBe(m.header_text);
      expect(bytesToHex(parts.ciphertext)).toBe(m.ciphertext_hex);
      expect(bytesToHex(signedItemBytes(built))).toBe(m.signed_bytes_hex);
      expect(bytesToHex(itemAad(parts.header))).toBe(m.hpke_aad_hex);
      expect(await ecdsaVerify(publicKeyOf(m.browser), signedItemBytes(built), parts.signature)).toBe(true);
      expect(await ecdsaVerify(publicKeyOf(m.browser), signedItemBytes(vector), hexToBytes(m.signature_hex))).toBe(true);
      // The rebuilt item passes the server's steps and the phone's.
      const browsers = browserList([registered.get(m.browser)!]);
      await verifyItem(built, pins, (id) => browsers.get(id));
      const opened = await openItem(built, pins, (id) => paired.get(id), await inboxKey());
      expect(opened.ok && bytesToHex(opened.proposal)).toBe(m.hpke_plaintext_hex);
    });
  }

  it("builds an item for a proposal and gets it back from the phone", async () => {
    const proposal: Proposal = {
      kind: "transaction.create",
      v: 1,
      transaction: {
        account_id: "A1", amount_minor: 1250, category_id: "C1", currency: "EUR", note: null, payee_id: null, payee_name: "Corner Café",
        split_legs: [], tag_ids: [], to_account_id: null, to_amount_minor: null, to_currency: null, transaction_date: "2026-11-09", type: "expense",
      },
    };
    const header = cases[0]!.expect.header!;
    const item = await buildItem({
      installationId: pins.installationId, itemId: header.item_id, browserDeviceId: header.browser_device_id, createdAtMs: 1790000000000,
      phoneInboxPublicKey: pins.phoneInboxPublicKey, signingKey: await signingKeyOf("A"), signingPublicKey: publicKeyOf("A"),
      proposal: encodeProposal(proposal),
    });
    const opened = await openItem(item, pins, (id) => paired.get(id), await inboxKey());
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(decodeProposal(opened.proposal).transaction.payee_name).toBe("Corner Café");
    }
  });

  it("refuses to build what the format cannot hold", async () => {
    const header = cases[0]!.expect.header!;
    const input = {
      installationId: pins.installationId, itemId: header.item_id, browserDeviceId: header.browser_device_id, createdAtMs: 1,
      phoneInboxPublicKey: pins.phoneInboxPublicKey, signingKey: await signingKeyOf("A"), signingPublicKey: publicKeyOf("A"),
      proposal: utf8("{}"),
    };
    await buildItem(input);
    await expect(buildItem({ ...input, proposal: utf8("x") })).rejects.toThrow();
    await expect(buildItem({ ...input, proposal: new Uint8Array(8193) })).rejects.toThrow();
    await expect(buildItem({ ...input, itemId: header.item_id.toUpperCase() })).rejects.toThrow();
    await expect(buildItem({ ...input, createdAtMs: -1 })).rejects.toThrow();
    await expect(buildItem({ ...input, phoneInboxPublicKey: new Uint8Array(65) })).rejects.toThrow();
  });

  it("writes the header in canonical order, by hand", () => {
    const parts = splitItem(hexToBytes(cases[0]!.item_hex));
    const header = parseItemHeader(parts.header);
    expect(encodeItemHeader(header)).toBe(new TextDecoder().decode(parts.header));
    expect(Object.keys(JSON.parse(encodeItemHeader(header))).join(",")).toBe(
      "browser_device_id,browser_signing_key_id,created_at_ms,enc,installation_id,item_id,phone_inbox_key_id,protocol,v",
    );
  });

  it("reassembles a split item byte for byte", () => {
    const vector = hexToBytes(cases[0]!.item_hex);
    const parts = splitItem(vector);
    expect(bytesToHex(assembleItem(parts.header, parts.ciphertext, parts.signature))).toBe(bytesToHex(vector));
  });
});

describe("the browser's own copy of an entry (outbox)", () => {
  for (const o of outboxCases) {
    it(`${o.name}: seals to the browser's recipient key and opens again`, async () => {
      const pkR = hexToBytes(o.pkR_hex);
      expect(bytesToHex(utf8(domainOutboxInfo))).toBe(o.info_hex);
      const aad = outboxAad(o.item_id, o.installation_id);
      expect(bytesToHex(aad)).toBe(o.aad_hex);
      const sealed = await seal(pkR, utf8(domainOutboxInfo), aad, hexToBytes(o.plaintext_hex), {
        privateKey: hexToBytes(o.skE_hex),
        publicKey: hexToBytes(o.enc_hex),
      });
      expect(bytesToHex(sealed.enc)).toBe(o.enc_hex);
      expect(bytesToHex(sealed.ciphertext)).toBe(o.ciphertext_hex);
      const recipient = await importP256PrivateKey(hexToBytes(o.skR_hex), pkR, "ECDH", ["deriveBits"]);
      const plain = await hpkeOpen(recipient, pkR, sealed.enc, utf8(domainOutboxInfo), aad, sealed.ciphertext);
      expect(bytesToHex(plain)).toBe(o.plaintext_hex);
      decodeProposal(plain);
    });
  }

  it("binds the copy to its item and installation", () => {
    const o = outboxCases[0]!;
    expect(bytesToHex(outboxAad(o.item_id, o.installation_id)) === bytesToHex(outboxAad(o.item_id.replace(/.$/, "f"), o.installation_id))).toBe(false);
    expect(() => outboxAad(o.item_id.toUpperCase(), o.installation_id)).toThrow();
    expect(outboxAad(o.item_id, o.installation_id).length).toBe(utf8("LNWEB-OUTBOX-AAD-v1").length + 36 + 16);
  });
});

describe("inbox domain strings", () => {
  it("are the ones conventions.md lists", () => {
    expect(domainInfo).toBe("LNWEB-INBOX-v1");
    expect(bytesToHex(concat(utf8(domainInfo)))).toBe(bytesToHex(utf8("LNWEB-INBOX-v1")));
  });
});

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

describe("inbox private keys", () => {
  it("never makes a key extractable while building and signing an item", async () => {
    const header = cases[0]!.expect.header!;
    const recorder = recordSubtle();
    try {
      const signingKey = await signingKeyOf("A");
      // A fresh ephemeral key (generateKey) and a fixed one (importKey with a private part).
      for (const ephemeral of [undefined, { privateKey: hexToBytes(cases[0]!.intermediates!.ephemeral_private_scalar_hex), publicKey: hexToBytes(cases[0]!.intermediates!.hpke_enc_hex) }]) {
        await buildItem({
          installationId: pins.installationId, itemId: header.item_id, browserDeviceId: header.browser_device_id, createdAtMs: 1,
          phoneInboxPublicKey: pins.phoneInboxPublicKey, signingKey, signingPublicKey: publicKeyOf("A"),
          proposal: utf8("{}"), ...(ephemeral ? { ephemeral } : {}),
        });
      }
    } finally {
      recorder.restore();
    }
    expect(recorder.calls.filter((c) => c.privateKey).length >= 3).toBe(true);
    expect(recorder.calls.filter((c) => c.method === "generateKey").length).toBe(1);
    expect(recorder.calls.filter((c) => c.extractable).length).toBe(0);
  });

  it("signs with a key that cannot be exported, and the vector key verifies it", async () => {
    const key = await signingKeyOf("B");
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("jwk", key)).rejects.toThrow();
    const message = utf8("a message signed in Chrome");
    const signature = await ecdsaSign(key, message);
    expect(signature.length).toBe(64);
    expect(await ecdsaVerify(publicKeyOf("B"), message, signature)).toBe(true);
    expect(await ecdsaVerify(publicKeyOf("A"), message, signature)).toBe(false);
  });
});
