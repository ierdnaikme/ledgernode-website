// Builds an inbox item in the worker (inbox.md part 1) and the outbox record that goes with it. The
// record is ready to store as `queued`; sending it is M10b. The signing key never leaves the
// worker: it is the non-extractable key keystore.ts unwrapped after unlock. No window, no document.

import type { PairedDevice } from "../keystore/idb";
import type { BrowserKeys } from "../keystore/keystore";
import { buildItem } from "../spec/inbox";
import { type ChangeProposal, decodeChange, encodeChange, isChange } from "../spec/changes";
import { type FileProposal, encodeFile } from "../spec/file";
import { type Proposal, encodeProposal } from "../spec/proposal";
import { encodeWithdraw, withdrawRoom } from "../spec/withdraw";
import { type OutboxRecord, sealLocalCopy } from "./outbox";
import type { Ephemeral } from "../crypto/hpke";

export interface QueueInput {
  /** The keys unwrapped after unlock. */
  keys: BrowserKeys;
  /** The paired device record: it holds the installation, the device ID and the phone's inbox key. */
  device: Pick<PairedDevice, "installationId" | "deviceId" | "phoneInboxPublicKey">;
  /** A create Proposal, a ChangeProposal (update, delete or review), or a file whose body is uploaded. */
  proposal: Proposal | ChangeProposal | FileDrop;
  nowMs: number;
  /**
   * Items this browser took back, the most important first. The item names as many as fit
   * (inbox.md part 8). Only for a phone that accepts inbox.withdraw.
   */
  withdrawn?: readonly string[];
  /** The ID a file's body was uploaded under, or a fixed ID for tests. Otherwise a fresh version 4 UUID, lowercase. */
  itemId?: string;
  /** Fixed ephemeral keys for the item and for the local copy, for known-answer tests only. */
  ephemeral?: { item?: Ephemeral; local?: Ephemeral };
}

/** A file.import proposal, as the worker builds it after uploading the body (files/upload.ts). */
export interface FileDrop {
  type: "file";
  file: FileProposal;
}

export function isFileDrop(proposal: object): proposal is FileDrop {
  return "type" in proposal && (proposal as { type: unknown }).type === "file";
}

function encodeAny(proposal: Proposal | ChangeProposal | FileDrop): Uint8Array<ArrayBuffer> {
  if (isFileDrop(proposal)) {
    return encodeFile(proposal.file);
  }

  return isChange(proposal) ? encodeChange(proposal) : encodeProposal(proposal);
}

/** What queueItem made: the record to store, and the withdrawn items its signed list names. */
export interface QueuedItem {
  record: OutboxRecord;
  withdrawn: string[];
}

/**
 * Encodes the proposal of any kind (it must pass the structural rules: SpecError proposal.* otherwise), builds
 * and signs the item, seals the local copy, and returns the record as `queued`. The local copy is the
 * proposal alone: the list is for the phone, and the browser keeps its own.
 */
export async function queueItem(input: QueueInput): Promise<QueuedItem> {
  const proposal = encodeAny(input.proposal);
  decodeChange(proposal); // the structural rules of every kind
  const itemId = input.itemId ?? crypto.randomUUID();
  const withdrawn = (input.withdrawn ?? []).slice(0, withdrawRoom(proposal.length));
  const item = await buildItem({
    installationId: input.device.installationId,
    itemId,
    browserDeviceId: input.device.deviceId,
    createdAtMs: input.nowMs,
    phoneInboxPublicKey: input.device.phoneInboxPublicKey,
    signingKey: input.keys.signingKey,
    signingPublicKey: input.keys.signingPublicKey,
    proposal: withdrawn.length === 0 ? proposal : encodeWithdraw(proposal, withdrawn),
    ...(input.ephemeral?.item ? { ephemeral: input.ephemeral.item } : {}),
  });
  const local = await sealLocalCopy(input.keys.recipientPublicKey, itemId, input.device.installationId, proposal, input.ephemeral?.local);

  return { record: { itemId, createdAtMs: input.nowMs, updatedAtMs: input.nowMs, state: "queued", reason: null, item, local }, withdrawn };
}
