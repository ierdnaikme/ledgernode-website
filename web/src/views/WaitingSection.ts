// What the Waiting panel (WaitingPanel.tsx) is built on: the states and reasons in words, the actions
// of "Browser flow" per state, the grouping of identical changes, the "changed on your iPhone since"
// hint, the order, and the chip's counts. The entries are not in the ledger, so filters, the footer and
// the reports ignore them.
import { type MessageKey, t } from "../i18n/i18n";
import type { Entry, InboxClient } from "../inbox/client";
import { processedPatienceMs } from "../inbox/outbox";
import type { ChangeProposal } from "../spec/changes";
import type { ReportClient } from "../reports/run";
import { queryOf, readChoices } from "../entry/choices";
import type { Choices } from "../entry/entryModel";
import { type Names, namesFrom, sameChangeKey } from "../edit/describe";
import type { MirrorRow } from "../inbox/changes";

/** The entries the sync line counts: still on their way to, or with, the phone. */
export function waitingCount(entries: readonly Entry[] | undefined): number {
  return (entries ?? []).filter((e) => e.state === "queued" || e.state === "sent" || e.state === "processed").length;
}

export const stateKeys = {
  queued: "outbox.state.queued",
  sent: "outbox.state.sent",
  processed: "outbox.state.processed",
  withdrawn: "outbox.state.withdrawn",
  declined: "outbox.state.declined",
  invalid: "outbox.state.invalid",
  failed: "outbox.state.failed",
  conflicted: "outbox.state.conflicted",
} as const satisfies Record<Entry["state"], MessageKey>;

/** The reasons of spec/inbox.md parts 2 and 4, in plain words; any other reason reads generically. */
const reasonKeys: Readonly<Record<string, MessageKey>> = {
  account_unavailable: "outbox.reason.account_unavailable",
  currency_mismatch: "outbox.reason.currency_mismatch",
  category_unavailable: "outbox.reason.category_unavailable",
  payee_unavailable: "outbox.reason.payee_unavailable",
  tag_unavailable: "outbox.reason.tag_unavailable",
  date_invalid: "outbox.reason.date_invalid",
  text_invalid: "outbox.reason.text_invalid",
  unreadable: "outbox.reason.unreadable",
  not_accepted: "outbox.reason.not_accepted",
  transaction_unavailable: "outbox.reason.transaction_unavailable",
  change_refused: "outbox.reason.change_refused",
  file_missing: "outbox.reason.file_missing",
  file_invalid: "outbox.reason.file_invalid",
  change_invalid: "outbox.reason.structural",
  malformed: "outbox.reason.structural",
  unsupported: "outbox.reason.unsupported",
  amount_invalid: "outbox.reason.structural",
  split_invalid: "outbox.reason.structural",
  transfer_invalid: "outbox.reason.structural",
};

export function reasonText(entry: Pick<Entry, "state" | "reason">): string | null {
  if (entry.state === "invalid") {
    return t(reasonKeys[entry.reason ?? ""] ?? "outbox.reason.other");
  }
  if (entry.state === "failed") {
    return t("outbox.failedReason", { code: entry.reason ?? "" });
  }

  return null;
}

export type Action = "withdraw" | "edit" | "resend" | "editAgain" | "dismiss";

/** The actions of "Browser flow", 4, for an entry at a time. */
export function actionsFor(entry: Entry, nowMs: number): readonly Action[] {
  const all = actionsOf(entry, nowMs);
  if (entry.file !== null) {
    // E21: a file is never edited or sent again; the owner drops it again.
    return all.filter((a) => a === "withdraw" || a === "dismiss");
  }

  // An update opens the edit panel; a deletion or a review answer has nothing to edit.
  return entry.change === null || entry.change.type === "update" ? all : all.filter((a) => a !== "edit" && a !== "editAgain");
}

function actionsOf(entry: Entry, nowMs: number): readonly Action[] {
  const old = nowMs - entry.updatedAtMs >= processedPatienceMs;
  switch (entry.state) {
    case "queued":
    case "sent":
      return ["withdraw", "edit"];
    case "withdrawn":
      return ["edit", "dismiss"];
    case "processed":
      return old ? ["resend", "dismiss"] : [];
    case "declined":
    case "invalid":
    case "failed":
    case "conflicted":
      return ["editAgain", "dismiss"];
  }
}

export const actionKeys = {
  withdraw: "outbox.withdraw",
  edit: "outbox.edit",
  resend: "outbox.resend",
  editAgain: "outbox.editAgain",
  dismiss: "outbox.dismiss",
} as const satisfies Record<Action, MessageKey>;

/** What the mirror says about the transactions the changes name, for their words. */
export interface Context {
  readonly choices: Choices;
  readonly names: Names;
  readonly rows: ReadonlyMap<string, MirrorRow>;
}

export async function loadContext(client: ReportClient, ids: readonly string[]): Promise<Context> {
  const choices = await readChoices(client);
  const names = namesFrom(choices);
  const rows = new Map<string, MirrorRow>();
  const query = queryOf(client);
  // In slices, to stay well inside SQLite's limit on bound parameters.
  for (let i = 0; i < ids.length; i += 200) {
    const slice = ids.slice(i, i + 200);
    const found = await query(
      `SELECT id, type, transaction_date, amount_minor, currency, account_id, payee_id, semantic_revision
       FROM transactions WHERE id IN (${slice.map(() => "?").join(",")})`,
      slice,
    );
    for (const r of found) {
      const id = String(r["id"]);
      rows.set(id, {
        transaction: {
          id,
          type: String(r["type"]),
          transaction_date: String(r["transaction_date"]),
          amount_minor: Number(r["amount_minor"]),
          currency: String(r["currency"]),
          account_id: String(r["account_id"]),
          to_account_id: null,
          to_amount_minor: null,
          to_currency: null,
          category_id: null,
          payee_id: r["payee_id"] === null ? null : String(r["payee_id"]),
          note: null,
          semantic_revision: Number(r["semantic_revision"]),
        },
        legs: [],
        tagIds: [],
      });
    }
  }

  return { choices, names, rows };
}

/** The revision a change was based on, for the "changed on your iPhone since" hint. */
function baseRevision(change: ChangeProposal): number | null {
  switch (change.type) {
    case "update":
      return change.update.base_semantic_revision;
    case "delete":
      return change.delete.base_semantic_revision;
    case "review":
      return null;
  }
}

/** True when the mirror shows that the phone changed the transaction after the change was made. */
export function changedSince(change: ChangeProposal, row: MirrorRow | undefined): boolean {
  const base = baseRevision(change);

  return base !== null && row !== undefined && row.transaction.semantic_revision !== base;
}

export const waitingStates: ReadonlySet<Entry["state"]> = new Set(["queued", "sent", "processed"]);

/** A row of the section: one entry, or identical changes in the same state (grouped). */
export type Item = { readonly kind: "one"; readonly entry: Entry } | { readonly kind: "group"; readonly entries: readonly Entry[] };

/** Groups identical changes in the same state; entries and single changes stay as they are, in order. */
export function groupEntries(entries: readonly Entry[]): Item[] {
  const items: Item[] = [];
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (entry.change === null) {
      items.push({ kind: "one", entry });
      continue;
    }
    const key = `${entry.state}|${entry.reason ?? ""}|${sameChangeKey(entry.change)}`;
    const group = groups.get(key);
    if (group === undefined) {
      const fresh = [entry];
      groups.set(key, fresh);
      items.push({ kind: "group", entries: fresh });
    } else {
      group.push(entry);
    }
  }

  return items.map((item) => (item.kind === "group" && item.entries.length === 1 ? { kind: "one", entry: item.entries[0]! } : item));
}

/** The actions a group offers: only those that need no form, applied to every entry in it. */
export const groupActions: ReadonlySet<Action> = new Set(["withdraw", "resend", "dismiss"]);

const attentionStates: ReadonlySet<Entry["state"]> = new Set(["declined", "invalid", "failed", "conflicted"]);

/** True when the phone did not add the entry, or the website could not send it. */
export function needsAttention(entry: Pick<Entry, "state">): boolean {
  return attentionStates.has(entry.state);
}

/** Entries that need attention first, then active ones, then withdrawn; newest first within each. */
export function sortEntries(entries: readonly Entry[]): Entry[] {
  const rank = (e: Entry): number => (needsAttention(e) ? 0 : e.state === "withdrawn" ? 2 : 1);

  return [...entries].sort((a, b) => rank(a) - rank(b) || b.createdAtMs - a.createdAtMs);
}

/**
 * What the header chip counts (QD5): active entries, entries that need attention, withdrawn ones, and
 * files the phone imported since the outbox opened (the short-lived rows).
 */
export function chipCounts(
  entries: readonly Entry[] | undefined,
  imported = 0,
): { readonly active: number; readonly attention: number; readonly withdrawn: number; readonly imported: number } {
  const all = entries ?? [];

  return { active: waitingCount(all), attention: all.filter(needsAttention).length, withdrawn: all.filter((e) => e.state === "withdrawn").length, imported };
}
