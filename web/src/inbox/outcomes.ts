// Applies the results of a 1.2 snapshot to the outbox.
// After each ingest, every result for this browser:
//   - applied deletes the record (the entry is in the ledger and the transactions list now);
//   - declined, invalid and conflicted (Phase 3) update it;
//   - a result for an item this outbox does not hold is ignored;
//   - a result for a withdrawn record applies too (W13: the phone may have fetched it first).
// A record the results do not mention is not touched. No window, no document.

import type { Inbox } from "../spec/mirror";
import { type OutboxRecord, type OutboxStore, OutboxTransitionError, applyTransition, transition } from "./outbox";

/** What applyOutcomes did, by item ID. */
export interface OutcomeReport {
  deleted: string[];
  updated: string[];
  /** Withdrawn or replaced items that the phone nevertheless fetched first and applied. */
  lateApplied: string[];
  /** Results that changed nothing: an unknown item, another browser's, or a record that already has a result. */
  ignored: string[];
}

/**
 * Applies the inbox's results to the records. deviceId is this browser's: results for other
 * browsers are ignored. A null inbox (a 1.0 or 1.1 snapshot) changes nothing.
 * withdrawnTombstones lists previously withdrawn/dismissed item IDs so late application by the
 * phone is surfaced instead of silently ignored.
 */
export async function applyOutcomes(
  store: OutboxStore,
  inbox: Inbox | null,
  deviceId: string,
  nowMs: number,
  withdrawnTombstones?: ReadonlySet<string>,
): Promise<OutcomeReport> {
  const report: OutcomeReport = { deleted: [], updated: [], lateApplied: [], ignored: [] };
  if (inbox === null || inbox.outcomes.length === 0) {
    return report;
  }
  const records = new Map<string, OutboxRecord>((await store.list()).map((r) => [r.itemId, r]));
  for (const result of inbox.outcomes) {
    if (result.browser_device_id !== deviceId) {
      report.ignored.push(result.item_id);
      continue;
    }
    const record = records.get(result.item_id);
    if (record === undefined) {
      if (result.outcome === "applied" && withdrawnTombstones?.has(result.item_id)) {
        report.lateApplied.push(result.item_id);
      } else {
        report.ignored.push(result.item_id);
      }
      continue;
    }
    try {
      const wasWithdrawn = record.state === "withdrawn";
      const change = transition(
        record,
        { type: "result", outcome: result.outcome, ...(result.reason === null ? {} : { reason: result.reason }) },
        nowMs,
      );
      await applyTransition(store, record, change);
      (change.kind === "delete" ? report.deleted : report.updated).push(result.item_id);
      if (wasWithdrawn && result.outcome === "applied") {
        report.lateApplied.push(result.item_id);
      }
    } catch (error) {
      if (!(error instanceof OutboxTransitionError)) {
        throw error;
      }
      report.ignored.push(result.item_id); // it already has a result, or it failed for good
    }
  }

  return report;
}
