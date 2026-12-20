// The value and the preview of bulk mode: what the owner has
// picked, the parameters it makes for `planBulk`, and what the action would do to the selected rows,
// drawn as "{k} will change: names" and one line per skip reason.
import { Fragment } from "preact";
import { Icon } from "../app/icons";
import type { BulkAction } from "../bulk/bulkEligibility";
import { rowBlocker } from "../bulk/bulkEligibility";
import { type BulkParams, type BulkRow, planBulk } from "../bulk/bulkModel";
import { namesFrom } from "../edit/describe";
import type { Choices, PayeeDraft } from "../entry/entryModel";
import { language } from "../i18n/current";
import { formatCount } from "../i18n/format";
import { type MessageKey, parts, t } from "../i18n/i18n";
import type { InboxClient } from "../inbox/client";
import { typeLabel } from "../views/FilterBuilder";

type Outbox = Pick<InboxClient, "propose" | "pending">;

/** What the owner has picked for the action. */
export interface Value {
  readonly categoryId: string;
  readonly payee: PayeeDraft;
  readonly date: string;
  readonly noteMode: "append" | "replace" | "clear";
  readonly note: string;
  readonly tagId: string;
}

export const noValue: Value = { categoryId: "", payee: { kind: "none" }, date: "", noteMode: "append", note: "", tagId: "" };

/** Whether the action has what it needs to plan (a deletion needs nothing). */
export function hasValue(action: BulkAction, v: Value): boolean {
  switch (action) {
    case "editCategory":
      return v.categoryId !== "";
    case "editPayee":
      return v.payee.kind === "existing" || (v.payee.kind === "new" && v.payee.name.trim() !== "");
    case "editDate":
      return v.date !== "";
    case "editNotes":
      return v.noteMode === "clear" || v.note.trim() !== "";
    case "addTag":
    case "removeTag":
      return v.tagId !== "";
    case "delete":
      return true;
  }
}

export function paramsOf(action: BulkAction, v: Value): BulkParams {
  switch (action) {
    case "editCategory":
      return { action, categoryId: v.categoryId };
    case "editPayee":
      return { action, payee: v.payee };
    case "editDate":
      return { action, date: v.date };
    case "editNotes":
      return { action, mode: v.noteMode, text: v.note };
    case "addTag":
    case "removeTag":
      return { action, tagId: v.tagId };
    case "delete":
      return { action };
  }
}

/** The name a row goes by in the preview and the bar: its payee, or its type. */
export function bulkRowName(row: BulkRow, choices: Choices): string {
  const tx = row.row.transaction;
  const payee = tx.type === "transfer" ? t("describe.none") : namesFrom(choices).payee(tx.payee_id, null);

  return payee === t("describe.none") ? typeLabel(tx.type) : payee;
}

export interface Preview {
  readonly items: readonly BulkRow[];
  readonly skipped: readonly { readonly reason: MessageKey; readonly rows: readonly BulkRow[] }[];
  /** The model refused the value (a date in the future, ...); null when it did not. */
  readonly refused: MessageKey | null;
}

function group(rows: readonly BulkRow[], reasons: ReadonlyMap<string, MessageKey>): Preview["skipped"] {
  const byReason = new Map<MessageKey, BulkRow[]>();
  for (const row of rows) {
    const reason = reasons.get(row.item.id);
    if (reason !== undefined) {
      byReason.set(reason, [...(byReason.get(reason) ?? []), row]);
    }
  }

  return [...byReason].map(([reason, list]) => ({ reason, rows: list }));
}

/**
 * What the action would do. With a value, `planBulk` decides every row; without one, only the
 * blockers that do not depend on the value are known (`rowBlocker` and a waiting change), which
 * is what "{k} can change" counts.
 */
export function previewOf(action: BulkAction, v: Value, rows: readonly BulkRow[], choices: Choices, today: string, pending: Outbox["pending"]["value"]): Preview {
  let refused: MessageKey | null = null;
  if (hasValue(action, v)) {
    const plan = planBulk(paramsOf(action, v), rows, choices, today, pending);
    if (plan.ok) {
      const picked = new Set(plan.items.map((item) => item.id));

      return {
        items: rows.filter((row) => picked.has(row.item.id)),
        skipped: group(rows, new Map(plan.skipped.map((s) => [s.id, s.reason]))),
        refused: null,
      };
    }
    refused = plan.message;
  }
  const waitingKind = action === "delete" ? "delete" : "update";
  const reasons = new Map<string, MessageKey>();
  for (const row of rows) {
    const blocked = rowBlocker(action, row.item);
    if (blocked !== null) {
      reasons.set(row.item.id, blocked);
    } else if (pending.some((p) => p.transactionId === row.item.id && p.kind === waitingKind)) {
      reasons.set(row.item.id, "bulk.skip.waiting");
    }
  }

  return { items: rows.filter((row) => !reasons.has(row.item.id)), skipped: group(rows, reasons), refused };
}

const shownNames = 4;

export function Names({ rows, choices }: { readonly rows: readonly BulkRow[]; readonly choices: Choices }) {
  if (rows.length === 0) {
    return null;
  }
  const more = rows.length - shownNames;

  return (
    <span class="bk-names">
      {rows.slice(0, shownNames).map((row) => bulkRowName(row, choices)).join(", ")}
      {more > 0 && `, ${t("quick.bulk.more", { count: formatCount(more, language) })}`}
    </span>
  );
}

/** A template of the catalog with its count in bold: "{count} will change". */
export function Counted({ templateKey, count, reason }: { readonly templateKey: "quick.bulk.willChange" | "quick.bulk.canChange" | "quick.bulk.skipped"; readonly count: number; readonly reason?: string }) {
  return (
    <>
      {parts(templateKey, templateKey === "quick.bulk.skipped" ? ["count", "reason"] : ["count"], language).map((part, index) =>
        part.kind === "text" ? (
          <Fragment key={index}>{part.text}</Fragment>
        ) : part.name === "count" ? (
          <b key={index}>{formatCount(count, language)}</b>
        ) : (
          <Fragment key={index}>{reason}</Fragment>
        ),
      )}
    </>
  );
}

/** The box under the sentence: how many rows change, which are skipped and why, and what is still to pick. */
export function PreviewBox({ ready, preview, choices }: { readonly ready: boolean; readonly preview: Preview; readonly choices: Choices }) {
  const k = preview.items.length;

  return (
    <div class="bk-preview" id="qe-bulk-preview" data-ready={ready ? "true" : "false"}>
      <div class="bk-line ok" id="qe-bulk-will">
        <Icon name="check" size={14} />
        <span>
          <Counted templateKey={ready && preview.refused === null ? "quick.bulk.willChange" : "quick.bulk.canChange"} count={k} />
          {k > 0 && ": "}
          <Names rows={preview.items} choices={choices} />
        </span>
      </div>
      {preview.skipped.map(({ reason, rows: skipped }) => (
        <div key={reason} class="bk-line skip" data-reason={reason}>
          <Icon name="info" size={14} />
          <span>
            <Counted templateKey="quick.bulk.skipped" count={skipped.length} reason={t(reason)} />{" "}
            <Names rows={skipped} choices={choices} />
          </span>
        </div>
      ))}
      {!ready && (
        <div class="bk-line wait" id="qe-bulk-pick">
          <Icon name="info" size={14} />
          <span>{t("quick.bulk.pickValue")}</span>
        </div>
      )}
    </div>
  );
}
