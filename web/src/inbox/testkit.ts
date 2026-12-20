// Test helpers for the inbox tests (not a test file, and never imported by production code): an
// in-memory OutboxStore, an enrolled browser's keys and a proposal to send.
import { eraseAll } from "../keystore/idb";
import { type BrowserKeys, enroll } from "../keystore/keystore";
import { deriveWrappingKey } from "../keystore/wrap";
import type { Proposal } from "../spec/proposal";
import type { OutboxRecord, OutboxStore } from "./outbox";

export const installationId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
export const deviceId = "11111111-2222-4333-8444-5555555555aa";

/** A map behind the OutboxStore interface. */
export class MemoryStore implements OutboxStore {
  readonly records = new Map<string, OutboxRecord>();

  async list(): Promise<OutboxRecord[]> {
    return [...this.records.values()].sort((a, b) => a.createdAtMs - b.createdAtMs || (a.itemId < b.itemId ? -1 : 1));
  }

  async get(itemId: string): Promise<OutboxRecord | undefined> {
    return this.records.get(itemId);
  }

  async put(record: OutboxRecord): Promise<void> {
    this.records.set(record.itemId, record);
  }

  async delete(itemId: string): Promise<void> {
    this.records.delete(itemId);
  }
}

export function expense(payee = "Corner Café", note: string | null = null): Proposal {
  return {
    kind: "transaction.create",
    v: 1,
    transaction: {
      account_id: "A1", amount_minor: 1250, category_id: "C1", currency: "EUR", note, payee_id: null, payee_name: payee,
      split_legs: [], tag_ids: [], to_account_id: null, to_amount_minor: null, to_currency: null, transaction_date: "2026-11-09", type: "expense",
    },
  };
}

export async function unlockedKeys(): Promise<BrowserKeys> {
  await eraseAll();

  return enroll({
    wrappingKey: await deriveWrappingKey(crypto.getRandomValues(new Uint8Array(32)), "enroll"),
    credentialId: crypto.getRandomValues(new Uint8Array(16)),
    prfSalt: crypto.getRandomValues(new Uint8Array(32)),
    label: "Chrome on Mac",
  });
}
