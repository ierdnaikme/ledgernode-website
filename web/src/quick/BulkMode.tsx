// Bulk mode of the palette: the selected rows change
// with one action, written as a sentence ("File 6 transactions under Groceries"). The head's tabs
// switch the action. As soon as the value is set the preview says, from `planBulk`, how many rows
// change and which are skipped and why; sending goes one item at a time with progress, then one toast
// with an Undo for the whole batch. The rows loaded once per data revision (trap T7); `planBulk`
// runs on every change because it is pure and cheap.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../app/icons";
import { showToast } from "../app/Toast";
import { type NotSent, actionIcons, actionLabel, shortWhy } from "../bulk/SelectionBar";
import { type BulkAction, maxSelection } from "../bulk/bulkEligibility";
import { type BulkRow, loadBulkRows, planBulk } from "../bulk/bulkModel";
import { ledgerFold } from "../db/fold";
import { type Choices, categoriesFor, emptyDraft, localToday } from "../entry/entryModel";
import { queryOf, readChoices } from "../entry/choices";
import { language } from "../i18n/current";
import { formatCount } from "../i18n/format";
import { type MessageKey, parts, t } from "../i18n/i18n";
import type { InboxClient } from "../inbox/client";
import { dataRevision } from "../net/sync";
import type { ReportClient } from "../reports/run";
import { Dialog } from "../ui/Dialog";
import { type Option, OptionList, moveActive, optionId } from "../ui/OptionList";
import { useAsync, useKeepReady } from "../views/useAsync";
import { type Value, PreviewBox, bulkRowName, hasValue, noValue, paramsOf, previewOf } from "./BulkPreview";
import { Banner, KeyHints } from "./Parts";
import { ActiveWord } from "./Sentence";
import { type Slot, createOptionId, dateText, optionsFor, payeeText, slotName } from "./words";

type Outbox = Pick<InboxClient, "propose" | "pending">;

interface Props {
  readonly client: ReportClient;
  readonly inbox: Outbox;
  /** The selected transaction IDs, in the order they were selected. */
  readonly ids: readonly string[];
  readonly action: BulkAction;
  /** The actions the phone takes; the head's tabs offer these. */
  readonly actions: readonly BulkAction[];
  /** Withdraws what the batch created (QD4); the palette's owner passes `undoSent`. */
  readonly undo: (itemIds: readonly string[]) => Promise<void>;
  readonly onClose: () => void;
  /** The batch is sent: the rows left out (they stay selected). */
  readonly onDone: (notSent: readonly NotSent[]) => void;
  /** The browser's local date; a test passes its own. */
  readonly today?: string | undefined;
}

type ValueSlot = Extract<Slot, "category" | "payee" | "date" | "tags">;

const wordOf: Readonly<Partial<Record<BulkAction, ValueSlot>>> = {
  editCategory: "category",
  editPayee: "payee",
  editDate: "date",
  addTag: "tags",
  removeTag: "tags",
};

const sentenceSlots: Readonly<Record<BulkAction, readonly string[]>> = {
  editCategory: ["count", "category"],
  editPayee: ["count", "payee"],
  editDate: ["count", "date"],
  editNotes: ["mode", "count"],
  addTag: ["count", "tag"],
  removeTag: ["tag", "count"],
  delete: ["count"],
};

export function BulkMode(props: Props) {
  const { client, ids } = props;
  const revision = dataRevision.value;
  // The rows load once per data revision (T7), never per keystroke; the last ones stay while a newer load runs.
  const data = useKeepReady(
    useAsync(async () => ({ choices: await readChoices(client), rows: await loadBulkRows(queryOf(client), ids.slice(0, maxSelection)) }), [client, revision]),
  );
  const cancel = useRef<() => boolean | undefined>(() => undefined);

  return (
    <Dialog
      id="quick-entry"
      class="quick-entry"
      data-mode="bulk"
      aria-labelledby="qe-heading"
      returnTo={document.querySelector<HTMLElement>(`#selection-bar [data-bulk="${props.action}"]`)}
      onClose={props.onClose}
      onCancel={() => cancel.current()}
    >
      <h2 id="qe-heading" class="visually-hidden">
        {t("quick.bulk.actions")}
      </h2>
      {data.status === "error" && <p class="error qe-state">{t("views.error")}</p>}
      {data.status === "loading" && (
        <p role="status" class="qe-state">
          {t("views.loading")}
        </p>
      )}
      {data.status === "ready" && <Panel {...props} choices={data.value.choices} rows={data.value.rows} cancel={cancel} />}
    </Dialog>
  );
}

interface PanelProps extends Props {
  readonly choices: Choices;
  readonly rows: readonly BulkRow[];
  readonly cancel: { current: () => boolean | undefined };
}

type Phase = { readonly done: number; readonly total: number } | null;

function Panel({ inbox, action: first, actions, undo, onClose, onDone, today: given, choices, rows, cancel }: PanelProps) {
  const today = given ?? localToday();
  const [action, setAction] = useState<BulkAction>(first);
  const [v, setV] = useState<Value>(noValue);
  const [active, setActive] = useState<ValueSlot | null>(wordOf[first] ?? null);
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState(0);
  const [phase, setPhase] = useState<Phase>(null);
  const [failed, setFailed] = useState(0);
  const moved = useRef(false);
  const pendingFocus = useRef<string | null>(first === "editNotes" ? "qe-note" : wordOf[first] === undefined ? "qe-send" : null);
  useLayoutEffect(() => {
    if (pendingFocus.current !== null) {
      document.getElementById(pendingFocus.current)?.focus();
      pendingFocus.current = null;
    }
  });

  const sending = phase !== null;
  const ready = hasValue(action, v);
  const preview = previewOf(action, v, rows, choices, today, inbox.pending.value);
  const k = preview.items.length;
  const count = rows.length;
  const word = wordOf[action];

  cancel.current = () => {
    if (sending) {
      return false;
    }
    if (active !== null) {
      closeWord("qe-send");

      return false;
    }

    return undefined;
  };

  function closeWord(focus: string | null): void {
    setActive(null);
    setQuery("");
    pendingFocus.current = focus;
  }

  function activate(slot: ValueSlot): void {
    setActive(slot);
    setQuery("");
    setHighlighted(0);
    moved.current = false;
  }

  function switchTo(next: BulkAction): void {
    setAction(next);
    setV({ ...noValue, noteMode: v.noteMode });
    setFailed(0);
    const slot = wordOf[next];
    if (slot !== undefined) {
      activate(slot);
    } else {
      closeWord(next === "editNotes" ? "qe-note" : "qe-send");
    }
  }

  const tagMeta = (tagId: string): string => t("quick.bulk.tagOn", { count: String(rows.filter((r) => r.row.tagIds.includes(tagId)).length), total: String(count) });
  const options = (slot: ValueSlot): readonly Option[] => {
    const context = { today, locale: language, query };
    const stub = emptyDraft("expense", choices, today);
    if (slot === "category") {
      const needle = ledgerFold(query.trim());

      return [...categoriesFor("expense", choices), ...categoriesFor("income", choices)]
        .filter((c) => needle === "" || ledgerFold(c.name).includes(needle))
        .map((c) => ({ id: c.id, label: c.name, tint: c.tint, meta: c.kind === "income" ? t("quick.options.income") : undefined }));
    }
    const list = optionsFor(slot, stub, choices, context);

    return slot === "tags" ? list.map((o) => ({ ...o, meta: tagMeta(o.id) })) : list;
  };

  function pick(slot: ValueSlot, option: Option): void {
    if (slot === "category") {
      setV({ ...v, categoryId: option.id });
    } else if (slot === "payee") {
      setV({ ...v, payee: option.id === createOptionId ? { kind: "new", name: query.trim() } : { kind: "existing", id: option.id } });
    } else if (slot === "date") {
      setV({ ...v, date: option.id });
    } else if (slot === "tags") {
      setV({ ...v, tagId: option.id });
    }
    setFailed(0);
    closeWord("qe-send");
  }

  function onWordKey(event: KeyboardEvent, slot: Slot): void {
    if (event.metaKey || event.ctrlKey || (slot !== "category" && slot !== "payee" && slot !== "date" && slot !== "tags")) {
      return;
    }
    const list = options(slot);
    const typed = query.trim() !== "";
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moved.current = true;
      setHighlighted(moveActive(highlighted, event.key === "ArrowDown" ? 1 : -1, list.length));
    } else if (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey)) {
      event.preventDefault();
      const option = list[highlighted];
      if (option !== undefined && (typed || moved.current)) {
        pick(slot, option);
      } else {
        closeWord("qe-send");
      }
    }
  }

  async function send(): Promise<void> {
    if (sending || k === 0 || !ready) {
      return;
    }
    // The plan is made again from the rows on screen and the outbox as it is now.
    const plan = planBulk(paramsOf(action, v), rows, choices, today, inbox.pending.value);
    if (!plan.ok || plan.items.length === 0) {
      return;
    }
    const total = plan.items.length;
    const sent: string[] = [];
    setFailed(0);
    setPhase({ done: 0, total });
    for (const item of plan.items) {
      try {
        sent.push((await inbox.propose(item.change)).itemId);
      } catch {
        break;
      }
      setPhase({ done: sent.length, total });
    }
    const batchUndo = (): Promise<void> => undo(sent);
    if (sent.length < total) {
      // A store failure stops the loop; what went out stays sent and can be undone.
      if (sent.length > 0) {
        showToast({ message: t("toast.bulkAll", { sent: formatCount(sent.length, language) }), undo: batchUndo });
      }
      setFailed(total - sent.length);
      setPhase(null);

      return;
    }
    const byId = new Map(rows.map((row) => [row.item.id, row]));
    const notSent = plan.skipped.flatMap((s) => {
      const row = byId.get(s.id);

      return row === undefined ? [] : [{ id: s.id, name: bulkRowName(row, choices), why: shortWhy(s.reason, action) }];
    });
    showToast({
      message:
        notSent.length === 0
          ? t("toast.bulkAll", { sent: formatCount(total, language) })
          : t("toast.bulk", { sent: formatCount(total, language), skipped: formatCount(notSent.length, language) }),
      undo: batchUndo,
    });
    onDone(notSent);
    onClose();
  }

  const deleting = action === "delete";
  const plural = (one: MessageKey, other: MessageKey): string => (k === 1 ? t(one) : t(other, { count: formatCount(k, language) }));
  const sendLabel = deleting ? plural("quick.bulk.sendDeletions.one", "quick.bulk.sendDeletions.other") : plural("quick.bulk.sendChanges.one", "quick.bulk.sendChanges.other");
  const countText = count === 1 ? t("quick.bulk.count.one") : t("quick.bulk.count.other", { count: formatCount(count, language) });
  const valueText = (slot: ValueSlot): string => {
    switch (slot) {
      case "category":
        return choices.categories.find((c) => c.id === v.categoryId)?.name ?? "";
      case "payee":
        return payeeText(v.payee, choices.payees);
      case "date":
        return dateText(v.date, today, language);
      case "tags":
        return v.tagId === "" ? "" : `#${choices.tags.find((tag) => tag.id === v.tagId)?.name ?? ""}`;
    }
  };
  const slotLabel = (slot: ValueSlot): string => slotName(slot);
  const tint = word === "category" ? choices.categories.find((c) => c.id === v.categoryId)?.tint : null;

  const sentence = parts(`quick.bulk.${action}`, sentenceSlots[action], language).map((part, index) => {
    if (part.kind === "text") {
      return (
        <span key={index} class="qe-text">
          {part.text}
        </span>
      );
    }
    if (part.name === "count") {
      return (
        <b key={index} class="bk-n" id="qe-bulk-count">
          {countText}
        </b>
      );
    }
    if (part.name === "mode") {
      return (
        <div key={index} class="qe-types bk-modes" role="radiogroup" aria-label={t("quick.bulk.noteMode")}>
          {(["append", "replace", "clear"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={v.noteMode === mode}
              data-note-mode={mode}
              disabled={sending}
              onClick={() => {
                setV({ ...v, noteMode: mode });
                pendingFocus.current = mode === "clear" ? "qe-send" : "qe-note";
              }}
            >
              {mode === "append" ? t("quick.bulk.noteAppend") : mode === "replace" ? t("bulk.note.replace") : t("bulk.note.clear")}
            </button>
          ))}
        </div>
      );
    }
    const slot: ValueSlot | undefined = word;
    if (slot === undefined) {
      return null;
    }
    if (active === slot) {
      return (
        <ActiveWord
          key={index}
          slot={slot}
          name={slotLabel(slot)}
          value={query}
          activeId={highlighted >= 0 ? optionId("qe-options", highlighted) : undefined}
          invalid={false}
          describedBy={undefined}
          onInput={(text) => {
            setQuery(text);
            setHighlighted(0);
            moved.current = false;
          }}
          onKeyDown={onWordKey}
        />
      );
    }
    const text = valueText(slot);

    return (
      <button
        key={index}
        type="button"
        class={`qe-word${text === "" ? " empty" : ""}`}
        id={`qe-word-${slot}`}
        data-word={slot}
        disabled={sending}
        aria-label={`${slotLabel(slot)}: ${text === "" ? t("quick.word.noValue", { word: slotLabel(slot) }) : text}`}
        onClick={() => {
          activate(slot);
        }}
      >
        {tint !== undefined && tint !== null && <span class={`dot tint-${tint}`} aria-hidden="true" />}
        <span class="qe-word-text">{text === "" ? slotLabel(slot) : text}</span>
      </button>
    );
  });

  const list = active === null ? [] : options(active);
  const selectedOf = (slot: ValueSlot): string | null =>
    slot === "category" ? v.categoryId : slot === "payee" ? (v.payee.kind === "existing" ? v.payee.id : null) : slot === "date" ? v.date : v.tagId;
  const caption = (slot: ValueSlot): string =>
    slot === "category"
      ? t("quick.options.categories")
      : slot === "payee"
        ? t("quick.options.payees")
        : slot === "date"
          ? t("quick.options.date")
          : action === "removeTag"
            ? t("quick.bulk.tagsOnSelection")
            : t("quick.options.tags");

  return (
    <div
      class="qe"
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          void send();
        }
      }}
    >
      <div class="qe-head">
        <div class="qe-types bk-tabs" role="radiogroup" aria-label={t("quick.bulk.actions")}>
          {actions.map((a) => (
              <button
                key={a}
                type="button"
                role="radio"
                id={`qe-bulk-${a}`}
                class={a === "delete" ? "neg" : undefined}
                aria-checked={a === action}
                data-bulk-action={a}
                title={actionLabel(a)}
                aria-label={actionLabel(a)}
                disabled={sending}
                onClick={() => {
                  switchTo(a);
                }}
              >
                <Icon name={actionIcons[a]} size={13} />
                <span class="bk-label">{actionLabel(a)}</span>
              </button>
          ))}
        </div>
        <span class="qe-context bk-context">{t("bulk.selected", { count: formatCount(count, language) })}</span>
        <button type="button" class="icon-button" id="qe-close" aria-label={t("quick.close")} title={t("quick.close")} disabled={sending} onClick={onClose}>
          <Icon name="x" size={17} />
        </button>
      </div>
      <div class="qe-main">
        <p class="qe-sentence" id="qe-sentence">
          {sentence}
        </p>
        {action === "editNotes" && v.noteMode !== "clear" && (
          <>
            <div class="qe-line">
              <span class="qe-note-icon" aria-hidden="true">
                <Icon name="note" size={16} />
              </span>
              <input
                id="qe-note"
                class="qe-note"
                type="text"
                autocomplete="off"
                placeholder={v.noteMode === "append" ? t("quick.bulk.notePlaceholderAppend") : t("quick.bulk.notePlaceholderReplace")}
                aria-label={t("entry.note")}
                value={v.note}
                disabled={sending}
                onInput={(event) => {
                  setV({ ...v, note: event.currentTarget.value });
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
                    event.preventDefault();
                    document.getElementById("qe-send")?.focus();
                  }
                }}
              />
            </div>
            {v.noteMode === "append" && <p class="hint bk-tip">{t("quick.bulk.appendHint")}</p>}
          </>
        )}
        {deleting && (
          <Banner kind="neg" icon="trash" id="qe-bulk-delete-text">
            {t("quick.bulk.deleteText")}
          </Banner>
        )}
        <PreviewBox ready={ready} preview={preview} choices={choices} />
        <p class="qe-error" id="qe-error" role="alert">
          {preview.refused !== null && ready ? t(preview.refused) : failed > 0 ? t("bulk.failed", { count: formatCount(failed, language) }) : ""}
        </p>
      </div>
      {active !== null && (
        <div class="qe-options">
          <p class="qe-caption">{caption(active)}</p>
          <OptionList options={list} selected={selectedOf(active)} active={highlighted} label={caption(active)} onPick={(option) => { pick(active, option); }} />
          {active === "date" && (
            <div class="qe-other-date">
              <label for="qe-other-date">{t("quick.options.otherDate")}</label>
              <input
                id="qe-other-date"
                type="date"
                max={today}
                value={v.date}
                onChange={(event) => {
                  if (event.currentTarget.value !== "") {
                    setV({ ...v, date: event.currentTarget.value });
                    closeWord("qe-send");
                  }
                }}
              />
            </div>
          )}
        </div>
      )}
      {sending && (
        <div class="qe-progress" id="qe-bulk-progress" role="status">
          <span class="visually-hidden">{t("bulk.sending", { done: formatCount(phase.done, language), total: formatCount(phase.total, language) })}</span>
          <span class="qe-progress-bar" style={{ width: `${String(Math.round((phase.done / phase.total) * 100))}%` }} />
        </div>
      )}
      <div class="qe-foot">
        <KeyHints send={t("quick.keys.send")} />
        <button type="button" class="outline" id="qe-cancel" disabled={sending} onClick={onClose}>
          {t("quick.cancel")}
        </button>
        <button
          type="button"
          id="qe-send"
          class={deleting ? "danger" : undefined}
          disabled={sending || !ready || preview.refused !== null || k === 0}
          onClick={() => {
            void send();
          }}
        >
          {sending ? t("bulk.sending", { done: formatCount(phase.done, language), total: formatCount(phase.total, language) }) : sendLabel}
        </button>
      </div>
    </div>
  );
}
