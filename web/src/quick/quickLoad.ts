// What the palette needs to change or delete one transaction: the row
// and its facts from the mirror, the rules that apply (E6), the words it starts from, and the waiting
// change it prefills from. It does what EditPanel.load did, except for the take-back: the waiting
// change is only withdrawn when the new one is sent (QD3), so Cancel leaves it where it is.
import { draftWithChange, lineText, namesFrom, rowTitle, updateLines } from "../edit/describe";
import { buildChange, draftFromRow } from "../edit/editModel";
import { allGroups, changedGroups } from "../edit/groups";
import { type Eligibility, type RowFacts, eligibility, loadRowFacts } from "../edit/eligibility";
import { deleteKind, updateKind } from "../edit/kinds";
import { queryOf } from "../entry/choices";
import type { Choices, EntryDraft, Group } from "../entry/entryModel";
import type { MessageKey } from "../i18n/i18n";
import { t } from "../i18n/i18n";
import type { InboxClient } from "../inbox/client";
import type { MirrorRow } from "../inbox/changes";
import type { ReportClient } from "../reports/run";
import type { Fields } from "../spec/changes";
import type { TransactionType } from "../spec/proposal";

/** What the palette was opened for. */
export interface ChangeRequest {
  readonly transactionId: string;
  readonly mode: "edit" | "delete";
  /** The waiting update to start from; without it the row's own waiting update (if any) is used. */
  readonly waitingItemId?: string | undefined;
  /** Opened from Needs Review under this reason: edit mode becomes review mode, and focus returns to that row. */
  readonly reviewReason?: string | undefined;
}

export interface LoadedChange {
  readonly facts: RowFacts;
  /** The row as the list shows it: payee or type, amount, date. */
  readonly title: string;
  /** The payee, or the type's name when there is none. */
  readonly name: string;
  readonly rules: Eligibility;
  /** The values the row has in the mirror: what "changed" is measured against; null when blocked or deleting. */
  readonly original: EntryDraft | null;
  /** The values the form starts with: the original, or the waiting update written over it. */
  readonly initial: EntryDraft | null;
  /** The waiting update the form was filled from; sending replaces it. */
  readonly waitingItemId: string | undefined;
  readonly waitingDelete: boolean;
  /** The message of the blocked view (QD14), or null when the row opens in the form. */
  readonly blocked: MessageKey | null;
  /** The phone takes deletions and nothing about the row forbids one. */
  readonly canDelete: boolean;
}

export async function loadChange(
  client: ReportClient,
  inbox: Pick<InboxClient, "entries" | "pending">,
  request: ChangeRequest,
  accepts: readonly string[],
  choices: Choices,
): Promise<LoadedChange | null> {
  const facts = await loadRowFacts(queryOf(client), request.transactionId);
  if (facts === null) {
    return null;
  }
  const rules = eligibility(facts);
  // A deletion carries no money group, so the size limit and currency mismatch never stop one.
  const rowStops = rules.blocked === "edit.blocked.tooLarge" || rules.blocked === "edit.blocked.currency" ? null : rules.blocked;
  const canDelete = accepts.includes(deleteKind) && rowStops === null;
  const blocked: MessageKey | null =
    request.mode === "delete" ? (canDelete ? null : (rowStops ?? "edit.update")) : (rules.blocked ?? (accepts.includes(updateKind) ? null : "edit.update"));

  const tx = facts.row.transaction;
  const names = namesFrom(choices);
  const who = names.payee(tx.payee_id, null);
  const typed = ["expense", "income", "refund", "transfer"].includes(tx.type);
  const name = typed && (tx.type === "transfer" || who === t("describe.none")) ? t(`entry.type.${tx.type as TransactionType}`) : who;
  const pending = inbox.pending.value.filter((p) => p.transactionId === request.transactionId);
  const waitingItemId = request.waitingItemId ?? pending.find((p) => p.kind === "update")?.itemId;
  const entry = waitingItemId === undefined ? undefined : inbox.entries.value?.find((e) => e.itemId === waitingItemId);
  const waiting = entry?.change?.type === "update" ? entry.change.update.changes : null;
  const original = blocked === null && request.mode === "edit" ? draftFromRow(facts.row, choices) : null;

  return {
    facts,
    title: rowTitle(facts.row, names),
    name,
    rules,
    original,
    initial: original === null || waiting === null ? original : draftWithChange(facts.row, waiting, choices),
    waitingItemId: waiting === null ? undefined : waitingItemId,
    waitingDelete: pending.some((p) => p.kind === "delete"),
    blocked,
    canDelete,
  };
}

// ---- What changed, in words (QD13) ----

/** The fields of an update that belong to each group. */
const groupField = { date: "date", account: "account", money: "money", note: "note", tags: "tags" } as const satisfies Record<Group, keyof Fields>;

/** The label of a group whose change cannot be put into words yet (the draft is not valid). */
const groupLabel = {
  date: "describe.date",
  account: "describe.account",
  money: "describe.amount",
  note: "describe.note",
  tags: "describe.tags",
} as const satisfies Record<Group, MessageKey>;

export interface ChangeGroup {
  readonly group: Group;
  /** "Amount: €6.40 → €6.90", one text per line of the group. */
  readonly lines: readonly string[];
}

/**
 * The groups the draft changes, each with its lines from describe.ts. While the draft is not valid
 * (an amount cleared, say) there is no update to describe, and each group is named instead.
 */
export function describeChanges(row: MirrorRow, original: EntryDraft, draft: EntryDraft, choices: Choices, today: string, rules: Eligibility): readonly ChangeGroup[] {
  const result = buildChange(row, original, draft, choices, today, rules);
  if (!result.ok || result.change.type !== "update") {
    return allGroups.filter((g) => changedGroups(original, draft, choices).has(g)).map((group) => ({ group, lines: [t(groupLabel[group])] }));
  }
  const { base, changes } = result.change.update;
  const names = namesFrom(choices);
  const currency = changes.account?.currency ?? row.transaction.currency;

  return result.groups.map((group) => {
    const field = groupField[group];

    return { group, lines: updateLines({ [field]: base[field] }, { [field]: changes[field] }, names, true, currency).map(lineText) };
  });
}

/** The draft with one group put back to the original's values. */
export function putBack(draft: EntryDraft, original: EntryDraft, group: Group): EntryDraft {
  switch (group) {
    case "date":
      return { ...draft, date: original.date };
    case "account":
      return { ...draft, accountId: original.accountId };
    case "note":
      return { ...draft, note: original.note };
    case "tags":
      return { ...draft, tagIds: original.tagIds };
    case "money":
      return {
        ...draft,
        type: original.type,
        amount: original.amount,
        categoryId: original.categoryId,
        split: original.split,
        payee: original.payee,
        toAccountId: original.toAccountId,
        toAmount: original.toAmount,
      };
  }
}
