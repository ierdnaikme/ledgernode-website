import inbox from "../../../spec/vectors/inbox-v1.json";
import { base64urlDecode, bytesToHex } from "../crypto/bytes";
import { eraseAll } from "../keystore/idb";
import { enroll } from "../keystore/keystore";
import { deriveWrappingKey } from "../keystore/wrap";
import { type ItemBrowser, openItem, verifyItem } from "../spec/inbox";
import { type Proposal, decodeProposal } from "../spec/proposal";
import { describe, expect, it } from "../test/runner";
import { queueItem } from "./item";
import { openLocalCopy } from "./outbox";

const installationId = inbox.reader.installation_id;
const deviceId = "11111111-2222-4333-8444-5555555555aa";

const proposal: Proposal = {
  kind: "transaction.create",
  v: 1,
  transaction: {
    account_id: "A1", amount_minor: 1250, category_id: "C1", currency: "EUR", note: "lunch", payee_id: null, payee_name: "Corner Café",
    split_legs: [], tag_ids: [], to_account_id: null, to_amount_minor: null, to_currency: null, transaction_date: "2026-11-09", type: "expense",
  },
};

describe("queueing an item in the worker", () => {
  it("returns a queued record with a signed item and a local copy that both open", async () => {
    await eraseAll();
    const keys = await enroll({
      wrappingKey: await deriveWrappingKey(crypto.getRandomValues(new Uint8Array(32)), "enroll"),
      credentialId: crypto.getRandomValues(new Uint8Array(16)),
      prfSalt: crypto.getRandomValues(new Uint8Array(32)),
      label: "Chrome on Mac",
    });
    // The phone's inbox key pair, as the paired device record would pin its public half.
    const phone = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const phonePublic = new Uint8Array(await crypto.subtle.exportKey("raw", phone.publicKey));
    const device = { installationId, deviceId, phoneInboxPublicKey: phonePublic };

    const { record } = await queueItem({ keys, device, proposal, nowMs: 1_790_000_000_000 });
    expect(record.state).toBe("queued");
    expect(record.reason).toBe(null);
    expect(record.createdAtMs).toBe(1_790_000_000_000);
    expect(record.updatedAtMs).toBe(1_790_000_000_000);
    expect(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.itemId)).toBe(true);

    // The server's steps 1 to 5 accept it from this browser, and the phone opens it.
    const me: ItemBrowser = { deviceId, signingPublicKey: keys.signingPublicKey };
    const verified = await verifyItem(record.item, { installationId, phoneInboxPublicKey: phonePublic }, (id) => (id === deviceId ? me : undefined));
    expect(verified.header.itemId).toBe(record.itemId);
    expect(verified.header.createdAtMs).toBe(record.createdAtMs);
    const opened = await openItem(record.item, { installationId, phoneInboxPublicKey: phonePublic }, (id) => (id === deviceId ? me : undefined), phone.privateKey);
    expect(opened.ok).toBe(true);
    const sent = opened.ok ? decodeProposal(opened.proposal) : undefined;
    expect(sent?.transaction.payee_name).toBe("Corner Café");

    // The browser's own copy holds the same proposal.
    const copy = await openLocalCopy(keys.recipientKey, keys.recipientPublicKey, record, installationId);
    expect(bytesToHex(copy)).toBe(opened.ok ? bytesToHex(opened.proposal) : "");

    // Two entries get two IDs, two items and two copies.
    const { record: second } = await queueItem({ keys, device, proposal, nowMs: 1_790_000_000_001 });
    expect(second.itemId === record.itemId).toBe(false);
    expect(bytesToHex(second.local.ciphertext) === bytesToHex(record.local.ciphertext)).toBe(false);
    await eraseAll();
  });

  it("refuses a proposal that fails the structural rules, and builds nothing", async () => {
    await eraseAll();
    const keys = await enroll({
      wrappingKey: await deriveWrappingKey(crypto.getRandomValues(new Uint8Array(32)), "enroll"),
      credentialId: crypto.getRandomValues(new Uint8Array(16)),
      prfSalt: crypto.getRandomValues(new Uint8Array(32)),
      label: "Chrome on Mac",
    });
    const device = { installationId, deviceId, phoneInboxPublicKey: base64urlDecode(inbox.reader.phone_inbox_public_key, 65) };
    const bad: Proposal = { ...proposal, transaction: { ...proposal.transaction, amount_minor: 0 } };
    await expect(queueItem({ keys, device, proposal: bad, nowMs: 1 })).rejects.toThrow();
    await eraseAll();
  });

  it("uses a fixed ID when given one", async () => {
    await eraseAll();
    const keys = await enroll({
      wrappingKey: await deriveWrappingKey(crypto.getRandomValues(new Uint8Array(32)), "enroll"),
      credentialId: crypto.getRandomValues(new Uint8Array(16)),
      prfSalt: crypto.getRandomValues(new Uint8Array(32)),
      label: "Chrome on Mac",
    });
    const device = { installationId, deviceId, phoneInboxPublicKey: base64urlDecode(inbox.reader.phone_inbox_public_key, 65) };
    const { record } = await queueItem({ keys, device, proposal, nowMs: 5, itemId: "00000000-0000-4000-8000-0000000000ff" });
    expect(record.itemId).toBe("00000000-0000-4000-8000-0000000000ff");
    await eraseAll();
  });
});
