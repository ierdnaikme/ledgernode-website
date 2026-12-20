import vectors from "../../../spec/vectors/file-v1.json";
import { base64urlEncode, bytesToHex, hexToBytes, utf8 } from "../crypto/bytes";
import { decodeChange } from "../spec/changes";
import type { FileProposal } from "../spec/file";
import { describe, expect, it } from "../test/runner";
import { FileBodyError, fileAad, maxBodySize, minBodySize, openFile, sealFile } from "./body";

interface BodyCase {
  name: string;
  item_id: string;
  media_type: string;
  size: number;
  plaintext_hex: string;
  key_hex: string;
  nonce_hex: string;
  aad_hex: string;
  body_hex: string;
  body_sha256_hex: string;
  proposal: string;
}

interface RejectionCase {
  name: string;
  item_id: string;
  proposal: string;
  found: boolean;
  body_hex: string;
  expect: { step: number; check: string; reason: string };
}

const installationId = vectors.installation_id;

function fileOf(text: string): FileProposal {
  const decoded = decodeChange(utf8(text));
  if (decoded.type !== "file") {
    throw new Error(`decoded as ${decoded.type}`);
  }

  return decoded.file;
}

describe("file-v1 bodies", () => {
  it("has the body limits", () => {
    expect(vectors.limits.min_body).toBe(minBodySize);
    expect(vectors.limits.max_body).toBe(maxBodySize);
  });

  for (const c of vectors.bodies as BodyCase[]) {
    it(`seals ${c.name} from its fixed key and nonce`, async () => {
      const plaintext = hexToBytes(c.plaintext_hex);
      const sealed = await sealFile(plaintext, c.item_id, installationId, { key: hexToBytes(c.key_hex), nonce: hexToBytes(c.nonce_hex) });
      expect(bytesToHex(fileAad(c.item_id, installationId))).toBe(c.aad_hex);
      expect(bytesToHex(sealed.body)).toBe(c.body_hex);
      expect(bytesToHex(sealed.bodySha256)).toBe(c.body_sha256_hex);
      expect(sealed.size).toBe(c.size);
    });

    it(`opens ${c.name} with its proposal`, async () => {
      const file = fileOf(c.proposal);
      expect(file.media_type).toBe(c.media_type);
      const plaintext = await openFile(hexToBytes(c.body_hex), file, c.item_id, installationId);
      expect(bytesToHex(plaintext)).toBe(c.plaintext_hex);
    });
  }
});

describe("file-v1 body rejections", () => {
  const rejections = vectors.body_rejections as RejectionCase[];

  it("cover every check", () => {
    expect([...new Set(rejections.map((c) => c.expect.step))].sort().join(",")).toBe("1,2,3,4,5,6");
  });

  for (const c of rejections) {
    it(c.name, async () => {
      try {
        await openFile(c.found ? hexToBytes(c.body_hex) : null, fileOf(c.proposal), c.item_id, installationId);
        throw new Error("opened");
      } catch (error) {
        if (!(error instanceof FileBodyError)) {
          throw error;
        }
        expect(error.step).toBe(c.expect.step);
        expect(error.check).toBe(c.expect.check);
        expect(error.reason).toBe(c.expect.reason);
      }
    });
  }
});

describe("sealing a file", () => {
  it("uses a fresh key and nonce every time", async () => {
    const plaintext = utf8("%PDF-1.7\n");
    const itemId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const a = await sealFile(plaintext, itemId, installationId);
    const b = await sealFile(plaintext, itemId, installationId);
    expect(bytesToHex(a.key) === bytesToHex(b.key)).toBe(false);
    expect(bytesToHex(a.nonce) === bytesToHex(b.nonce)).toBe(false);
    expect(a.body.length).toBe(plaintext.length + 24);
  });

  it("refuses an empty file and one over 16 MiB", async () => {
    const itemId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    await expect(sealFile(new Uint8Array(0), itemId, installationId)).rejects.toThrow();
    await expect(sealFile(new Uint8Array(16 * 1024 * 1024 + 1), itemId, installationId)).rejects.toThrow();
  });

  // A body sealed here with WebCrypto's own random key and nonce. The Go side of the browser suite
  // (web/webtest) reads it from globalThis and opens it with internal/fileblob.
  it("leaves a sample for Go to open", async () => {
    const itemId = crypto.randomUUID();
    const plaintext = utf8("%PDF-1.7\nsealed in the browser\n");
    const sealed = await sealFile(plaintext, itemId, installationId);
    const proposal = `{"file":{"body_sha256":"${base64urlEncode(sealed.bodySha256)}","key":"${base64urlEncode(sealed.key)}","media_type":"application/pdf","name":"browser.pdf","nonce":"${base64urlEncode(sealed.nonce)}","size":${sealed.size}},"kind":"file.import","v":1}`;
    expect(bytesToHex(await openFile(sealed.body, fileOf(proposal), itemId, installationId))).toBe(bytesToHex(plaintext));
    (globalThis as { __lnwebFileSample?: unknown }).__lnwebFileSample = {
      item_id: itemId,
      installation_id: installationId,
      proposal,
      body: base64urlEncode(sealed.body),
      plaintext: base64urlEncode(plaintext),
    };
  });
});
