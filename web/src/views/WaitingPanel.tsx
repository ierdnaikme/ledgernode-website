// The Waiting chip and its panel: every entry this browser
// proposed that the phone has not added yet, in a dialog under a chip in the Transactions card head.
// The entries are not rows of the list. A new entry reads as the palette's sentence with static words;
// a change, a deletion or a review answer reads as a kind label and the row in words. Edit and Edit and
// send again open the palette; the entry is only taken back when that is sent (QD3).
import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../app/icons";
import { language } from "../i18n/current";
import { formatDate, formatMoney } from "../i18n/format";
import { t } from "../i18n/i18n";
import { type Names, changeLines, lineText, rowTitle } from "../edit/describe";
import { type Choices, localToday, prefill } from "../entry/entryModel";
import type { Entry, ImportedFile, InboxClient } from "../inbox/client";
import { transactionIdOf } from "../inbox/pending";
import type { ReportClient } from "../reports/run";
import type { ChangeRequest } from "../quick/quickLoad";
import { type Slot, sentenceParts, slotName, wordText } from "../quick/words";
import { Dialog } from "../ui/Dialog";
import { formatFileSize } from "../files/DropZone";
import type { FileSummary } from "../spec/file";
import {
  type Action,
  type Context,
  actionKeys,
  actionsFor,
  changedSince,
  chipCounts,
  groupActions,
  groupEntries,
  loadContext,
  needsAttention,
  reasonText,
  sortEntries,
  stateKeys,
  waitingStates,
} from "./WaitingSection";
import { dataRevision } from "../net/sync";
import { useAsync, useKeepReady } from "./useAsync";

/**
 * Whether the panel is open. A module signal, so the panel's state is not tied to one mount of the view.
 * TransactionsView clears it when it goes away (another tab, a lock); an ingest does not remount it.
 */
export const waitingOpen = signal(false);

/** The chip: counts of what waits and what was not added; gone when there are no entries and no imported files. */
export function WaitingChip({ entries, imported = [], open, onOpen }: {
  readonly entries: readonly Entry[] | undefined;
  readonly imported?: readonly ImportedFile[];
  readonly open: boolean;
  readonly onOpen: () => void;
}) {
  const total = (entries?.length ?? 0) + imported.length;
  const [bump, setBump] = useState(false);
  const before = useRef(total);
  // A short pulse after each send.
  useEffect(() => {
    if (total > before.current) {
      setBump(true);
      const timer = setTimeout(() => {
        setBump(false);
      }, 600);
      before.current = total;

      return () => {
        clearTimeout(timer);
      };
    }
    before.current = total;

    return undefined;
  }, [total]);
  if (total === 0) {
    return null;
  }
  const counts = chipCounts(entries, imported.length);
  const { active, attention, withdrawn } = counts;
  const importedText = counts.imported === 1 ? t("waiting.chip.imported.one") : t("waiting.chip.imported.other", { count: String(counts.imported) });
  const activeText = active === 1 ? t("waiting.chip.active.one") : t("waiting.chip.active.other", { count: String(active) });
  const attentionText = attention === 1 ? t("waiting.chip.attention.one") : t("waiting.chip.attention.other", { count: String(attention) });

  return (
    <button
      type="button"
      id="waiting-chip"
      class={`waiting-chip${attention > 0 ? " attn" : ""}${bump ? " bump" : ""}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={t("waiting.chip.label")}
      onClick={onOpen}
    >
      <Icon name="phone" size={14} />
      <span class="chip-words">
        {active > 0 && activeText}
        {active > 0 && attention > 0 && " · "}
        {attention > 0 && <span class="attn-t">{attentionText}</span>}
        {active === 0 && attention === 0 && (counts.imported > 0 ? importedText : t("waiting.chip.withdrawn", { count: String(withdrawn) }))}
      </span>
      <Icon name="chevron-down" size={13} />
    </button>
  );
}

interface PanelProps {
  readonly inbox: InboxClient;
  readonly client?: ReportClient | undefined;
  readonly onClose: () => void;
  /** Edit or Edit and send again on a new entry: the palette opens with its proposal; the entry is taken back on Send. */
  readonly onEditEntry: (entry: Entry) => void;
  /** The same for a waiting update: the palette opens on its transaction. */
  readonly onEditChange: (request: ChangeRequest) => void;
  readonly now?: () => number;
}

/** Under the chip on wide windows; below 40rem the stylesheet makes the panel a bottom sheet. */
function anchor(): { top: string; right: string; maxHeight: string } | undefined {
  const chip = document.getElementById("waiting-chip");
  if (chip === null || window.innerWidth <= 640) {
    return undefined;
  }
  const box = chip.getBoundingClientRect();

  return { top: `${String(box.bottom + 8)}px`, right: `${String(Math.max(12, window.innerWidth - box.right))}px`, maxHeight: `${String(window.innerHeight - box.bottom - 24)}px` };
}

export function WaitingPanel({ inbox, client, onClose, onEditEntry, onEditChange, now = Date.now }: PanelProps) {
  const entries = inbox.entries.value ?? [];
  const imported = inbox.imported.value;
  const status = inbox.status.value;
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [place] = useState(anchor);
  const ids = [...new Set(entries.flatMap((e) => (e.change === null ? [] : [transactionIdOf(e.change)])))].sort();
  const idsKey = ids.join(",");
  // An ingest does not remount the panel: the rows are read again for the new snapshot, and stay meanwhile.
  const context = useKeepReady(useAsync(async () => (client === undefined ? null : loadContext(client, ids)), [client, idsKey, dataRevision.value]));
  const ctx = context.status === "ready" ? context.value : null;

  const act = async (entry: Entry, action: Action): Promise<void> => {
    setNotice(null);
    try {
      switch (action) {
        case "withdraw": {
          const after = await inbox.withdraw(entry.itemId);
          setNotice(after.state === "withdrawn" ? t("outbox.withdrawn") : t("outbox.tooLate"));
          break;
        }
        case "edit":
        case "editAgain":
          if (entry.change?.type === "update") {
            onEditChange({ transactionId: entry.change.update.transaction_id, mode: "edit", waitingItemId: entry.itemId });
          } else if (entry.proposal === null) {
            setNotice(t("outbox.actionFailed"));
          } else {
            onEditEntry(entry);
          }
          break;
        case "resend":
          await inbox.resend(entry.itemId);
          break;
        case "dismiss":
          if (entry.state === "processed" && confirming !== entry.itemId) {
            setConfirming(entry.itemId);

            return;
          }
          setConfirming(null);
          await inbox.dismiss(entry.itemId);
          break;
      }
    } catch {
      setNotice(t("outbox.actionFailed"));
    }
  };

  const actOnGroup = async (key: string, group: readonly Entry[], action: Action): Promise<void> => {
    setNotice(null);
    if (action === "dismiss" && group[0]?.state === "processed" && confirming !== key) {
      setConfirming(key);

      return;
    }
    setConfirming(null);
    try {
      for (const entry of group) {
        if (action === "withdraw") {
          await inbox.withdraw(entry.itemId);
        } else if (action === "resend") {
          await inbox.resend(entry.itemId);
        } else if (action === "dismiss") {
          await inbox.dismiss(entry.itemId);
        }
      }
    } catch {
      setNotice(t("outbox.actionFailed"));
    }
  };

  const items = groupEntries(sortEntries(entries));

  return (
    <Dialog
      id="waiting-panel"
      class={place === undefined ? "waiting-panel" : "waiting-panel anchored"}
      aria-labelledby="waiting-heading"
      style={place}
      returnTo={document.getElementById("waiting-chip")}
      onClose={onClose}
    >
      <header class="w-head">
        <div>
          <h3 id="waiting-heading">{t("outbox.heading", { count: entries.length + imported.length })}</h3>
          <p class="hint">{t("outbox.notCounted")}</p>
        </div>
        <button type="button" class="icon-button" id="waiting-close" aria-label={t("entry.close")} title={t("entry.close")} onClick={onClose}>
          <Icon name="x" size={17} />
        </button>
      </header>
      {status.full && (
        <p class="banner warn" id="waiting-full">
          {t("outbox.full")}
        </p>
      )}
      {notice !== null && (
        <p role="status" class="w-notice" id="waiting-notice">
          {notice}
        </p>
      )}
      {entries.length === 0 && imported.length === 0 ? (
        <p class="w-empty" id="waiting-empty">
          <Icon name="check" size={16} />
          {t("waiting.empty")}
        </p>
      ) : (
        <ul class="w-list" id="waiting-section">
          {imported.map((done) => (
            <ImportedRow
              key={`imported-${done.itemId}`}
              imported={done}
              onDismiss={() => {
                setNotice(null);
                inbox.dismissImported(done.itemId).catch(() => {
                  setNotice(t("outbox.actionFailed"));
                });
              }}
            />
          ))}
          {items.map((item) =>
            item.kind === "group" ? (
              <GroupRow key={`group-${item.entries[0]!.itemId}`} entries={item.entries} ctx={ctx} confirming={confirming} now={now} onAct={actOnGroup} onCancel={() => setConfirming(null)} />
            ) : (
              <EntryRow key={item.entry.itemId} entry={item.entry} ctx={ctx} confirming={confirming} now={now} onAct={act} onCancel={() => setConfirming(null)} />
            ),
          )}
        </ul>
      )}
    </Dialog>
  );
}

// ---- One entry ----

/** A new entry as the palette's sentence with static words; a missing category reads in red italics. */
function Sentence({ entry, choices }: { readonly entry: Entry; readonly choices: Choices | undefined }) {
  const proposal = entry.proposal;
  if (proposal === null) {
    return <span class="waiting-title">{t("outbox.unreadable")}</span>;
  }
  const tx = proposal.transaction;
  const positive = tx.type === "income" || tx.type === "refund";
  const amount = tx.type === "transfer" ? formatMoney(tx.amount_minor, tx.currency, language) : formatMoney(positive ? tx.amount_minor : -tx.amount_minor, tx.currency, language);
  if (choices === undefined) {
    return (
      <>
        <b class={`waiting-title w-amt${positive ? " pos" : ""}`}>{amount}</b> <span class="waiting-date">{formatDate(tx.transaction_date, language)}</span>
      </>
    );
  }
  const draft = prefill(proposal, choices);
  const cross = tx.type === "transfer" && tx.to_currency !== null && tx.to_currency !== tx.currency;
  const runs = sentenceParts(tx.type, cross);
  const context = { today: localToday(), locale: language };
  const out = [];
  for (let i = 0; i < runs.length; i++) {
    const part = runs[i]!;
    if (part.kind === "text") {
      // The word before the date ("on") becomes a dot, as the mockup has it.
      out.push(<span key={i}>{runs[i + 1]?.kind === "slot" && (runs[i + 1] as { name: string }).name === "date" ? " · " : part.text}</span>);
      continue;
    }
    const slot = part.name as Slot;
    const text = wordText(slot, draft, choices, context);
    const missing = text === "" && slot === "category";
    out.push(
      <b key={i} class={missing ? "missing" : undefined} data-word={slot}>
        {text === "" ? t("quick.word.noValue", { word: slotName(slot) }) : text}
      </b>,
    );
  }

  return (
    <>
      <b class={`w-amt${positive ? " pos" : ""}`}>
        {positive ? "+" : tx.type === "transfer" ? "" : "−"}
        {amount.replace(/^[-−+]/, "")}
      </b>{" "}
      <span class="waiting-title">{out}</span>
    </>
  );
}

function ChangeMain({ entry, ctx }: { readonly entry: Entry; readonly ctx: Context | null }) {
  const change = entry.change!;
  const row = ctx?.rows.get(transactionIdOf(change));
  const kind = change.type === "delete" ? "waiting.kind.delete" : change.type === "review" ? "waiting.kind.review" : "waiting.kind.update";
  const icon = change.type === "delete" ? "trash" : change.type === "review" ? "flag" : "pencil";

  return (
    <>
      <span class={`w-kind${change.type === "delete" ? " neg" : ""}`}>
        <Icon name={icon} size={12} />
        {t(kind)}
      </span>
      {row !== undefined && ctx !== null ? (
        // rowTitle already reads "payee · amount · date", as the list shows the row.
        <b class="waiting-title">{rowTitle(row, ctx.names)}</b>
      ) : (
        <span class="waiting-title">{t(`outbox.change.${change.type}` as const)}</span>
      )}
    </>
  );
}

/** A file dropped on the website: its name, type and size (E21: nothing else of it is kept). */
function FileMain({ file }: { readonly file: FileSummary }) {
  return (
    <>
      <span class="w-kind">
        <Icon name="note" size={12} />
        {t("waiting.kind.file")}
      </span>
      <b class="waiting-title" data-file-name>
        {file.name}
      </b>{" "}
      <span class="waiting-date">
        {t(file.media_type === "application/pdf" ? "files.type.pdf" : "files.type.csv")} · {formatFileSize(file.size)}
      </span>
    </>
  );
}

/**
 * A file the phone imported: it has left the outbox, and this row says so until it is dismissed or the
 * page is reloaded or locked (memory only). Its transactions are in the list once the phone has published.
 */
function ImportedRow({ imported, onDismiss }: { readonly imported: ImportedFile; readonly onDismiss: () => void }) {
  return (
    <li class="w-entry" data-item-id={imported.itemId} data-state="imported" data-kind="file">
      <div class="w-main">
        <FileMain file={imported.file} />
      </div>
      <div class="w-foot">
        <span class="state-badge" data-state="imported">
          {t("outbox.state.imported")}
        </span>
        <span class="grow" />
        <button type="button" class="sm outline" data-action="dismiss" onClick={onDismiss}>
          {t("outbox.dismiss")}
        </button>
      </div>
    </li>
  );
}

interface RowProps {
  readonly ctx: Context | null;
  readonly confirming: string | null;
  readonly now: () => number;
  readonly onCancel: () => void;
}

function Badge({ entry }: { readonly entry: Entry }) {
  const reason = reasonText(entry);

  return (
    <>
      {reason !== null && <span class="waiting-reason">{reason}</span>}
      <span class="state-badge" data-state={entry.state}>
        {t(stateKeys[entry.state])}
      </span>
    </>
  );
}

function ActionButtons({ id, entry, confirming, now, labels, only, onAct, onCancel }: {
  readonly confirming: string | null;
  readonly now: () => number;
  readonly onCancel: () => void;
  readonly id: string;
  readonly entry: Entry;
  readonly labels: (action: Action) => string;
  readonly only: (action: Action) => boolean;
  readonly onAct: (action: Action) => void;
}) {
  return (
    <>
      <span class="grow" />
      {actionsFor(entry, now())
        .filter(only)
        .map((action) => (
          <button
            key={action}
            type="button"
            class={`sm ${action === "dismiss" || action === "withdraw" ? "outline" : "secondary"}`}
            data-action={action}
            onClick={() => {
              onAct(action);
            }}
          >
            {confirming === id && action === "dismiss" ? t("outbox.dismissConfirm") : labels(action)}
          </button>
        ))}
      {confirming === id && (
        <button type="button" class="sm outline" data-action="cancel" onClick={onCancel}>
          {t("outbox.cancel")}
        </button>
      )}
    </>
  );
}

function EntryRow({ entry, ctx, confirming, now, onAct, onCancel }: RowProps & { readonly entry: Entry; readonly onAct: (entry: Entry, action: Action) => Promise<void> }) {
  const row = entry.change === null ? undefined : ctx?.rows.get(transactionIdOf(entry.change));
  const lines = entry.change !== null && ctx !== null ? changeLines(entry.change, ctx.names, true, row?.transaction.currency ?? null) : [];
  const moved = entry.change !== null && waitingStates.has(entry.state) && changedSince(entry.change, row);

  return (
    <li
      class={`w-entry${needsAttention(entry) ? " attn" : ""}`}
      data-item-id={entry.itemId}
      data-state={entry.state}
      data-kind={entry.file !== null ? "file" : (entry.change?.type ?? "create")}
    >
      <div class="w-main">
        {entry.file !== null ? (
          <FileMain file={entry.file} />
        ) : entry.change === null ? (
          <Sentence entry={entry} choices={ctx?.choices} />
        ) : (
          <ChangeMain entry={entry} ctx={ctx} />
        )}
      </div>
      {lines.length > 0 && (
        <ul class="waiting-lines">
          {lines.map((line, i) => (
            <li key={i}>{lineText(line)}</li>
          ))}
        </ul>
      )}
      {moved && <p class="hint waiting-moved">{t("outbox.changedSince")}</p>}
      <div class="w-foot">
        <Badge entry={entry} />
        <ActionButtons
          id={entry.itemId}
          entry={entry}
          confirming={confirming}
          now={now}
          labels={(action) => t(actionKeys[action])}
          only={() => true}
          onAct={(action) => {
            void onAct(entry, action);
          }}
          onCancel={onCancel}
        />
      </div>
      {confirming === entry.itemId && (
        <p class="w-confirm" id={`waiting-confirm-${entry.itemId}`}>
          {t("outbox.dismissProcessed")}
        </p>
      )}
    </li>
  );
}

const groupLabels = { withdraw: "waiting.withdrawAll", resend: "waiting.resendAll", dismiss: "waiting.dismissAll" } as const;

/** The first three transactions' names and how many more there are. */
function groupNames(entries: readonly Entry[], ctx: Context | null): string {
  if (ctx === null) {
    return "";
  }
  const names: Names = ctx.names;
  const titles = entries.map((e) => {
    const row = e.change === null ? undefined : ctx.rows.get(transactionIdOf(e.change));

    return row === undefined ? "" : rowTitle(row, names);
  });
  const shown = titles.filter((name) => name !== "").slice(0, 3).join(", ");

  return entries.length > 3 ? `${shown} ${t("waiting.more", { count: String(entries.length - 3) })}` : shown;
}

function GroupRow({ entries, ctx, confirming, now, onAct, onCancel }: RowProps & { readonly entries: readonly Entry[]; readonly onAct: (key: string, group: readonly Entry[], action: Action) => Promise<void> }) {
  const first = entries[0]!;
  const change = first.change!;
  const key = `group-${first.itemId}`;
  const names = groupNames(entries, ctx);
  const lines = ctx === null ? [] : changeLines(change, ctx.names, false);

  return (
    <li class={`w-entry w-group${needsAttention(first) ? " attn" : ""}`} data-item-id={first.itemId} data-group={entries.length} data-state={first.state} data-kind={change.type}>
      <div class="w-main">
        <span class={`w-kind${change.type === "delete" ? " neg" : ""}`}>
          <Icon name="list" size={12} />
          {t("waiting.kind.bulk")}
        </span>
        <b class="waiting-title">{t(`outbox.group.${change.type}` as const, { count: entries.length })}</b>
        {names !== "" && <> · {names}</>}
      </div>
      {lines.length > 0 && (
        <ul class="waiting-lines">
          {lines.map((line, i) => (
            <li key={i}>{lineText(line)}</li>
          ))}
        </ul>
      )}
      <div class="w-foot">
        <Badge entry={first} />
        <ActionButtons
          id={key}
          entry={first}
          confirming={confirming}
          now={now}
          labels={(action) => t(groupLabels[action as keyof typeof groupLabels])}
          only={(action) => groupActions.has(action)}
          onAct={(action) => {
            void onAct(key, entries, action);
          }}
          onCancel={onCancel}
        />
      </div>
      {confirming === key && (
        <p class="w-confirm" id={`waiting-confirm-${first.itemId}`}>
          {t("outbox.dismissProcessed")}
        </p>
      )}
    </li>
  );
}
