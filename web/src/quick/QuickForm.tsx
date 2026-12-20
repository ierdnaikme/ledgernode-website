// The sentence form of the palette: the amount,
// the words of the sentence and their options, the note and tags line, the footer, and what Send does in
// add, entry, edit and review mode. QuickEntry.tsx wraps it in the dialog and loads what it needs.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { type Eligibility, typesFor } from "../edit/eligibility";
import { buildChange } from "../edit/editModel";
import { amountKey, changedGroups } from "../edit/groups";
import { formatDate } from "../i18n/format";
import { Icon } from "../app/icons";
import { showToast } from "../app/Toast";
import { language } from "../i18n/current";
import { type MessageKey, t } from "../i18n/i18n";
import type { Entry } from "../inbox/client";
import type { MirrorRow } from "../inbox/changes";
import type { Proposal, TransactionType } from "../spec/proposal";
import { type Option, moveActive } from "../ui/OptionList";
import {
  type Choices,
  type EntryDraft,
  type EntryField,
  accountsFor,
  buildProposal,
  categoriesFor,
  type Group,
  emptyDraft,
  prefill,
  suggestCategory,
} from "../entry/entryModel";
import { reasonTitle, reviewHintKey } from "../review/reviewData";
import { Banner, EntryBanner, ChangesList, QeFoot, QeHead } from "./Parts";
import { describeChanges, putBack } from "./quickLoad";
import { type Outbox, undoSent } from "./QuickOutbox";
import { ActiveWord, OptionsPanel, Sentence } from "./Sentence";
import { SplitWords } from "./SplitWords";
import { type Slot, changedSlots, slotOfReason, slotOfReview, createOptionId, currencySymbol, isCrossCurrency, nextSlot, optionsFor, previousSlot, skipAfterPayee, slotOfField, slotsFor, splitOptionId, wordText } from "./words";

const entryTypes: readonly TransactionType[] = ["expense", "income", "refund", "transfer"];
const noSlots: ReadonlySet<Slot> = new Set();
const noGroups: ReadonlySet<Group> = new Set();

/** "Add another" is kept in memory for the session (the plan's footer). */
let addAnotherKept = true;

/** What the form needs to change one transaction (Q4). */
export interface EditContext {
  readonly row: MirrorRow;
  readonly rules: Eligibility;
  /** The values the row has in the mirror. */
  readonly original: EntryDraft;
  /** The values to start from: the original, or the waiting update written over it. */
  readonly initial: EntryDraft;
  /** The waiting update the form was filled from; sending takes it back and replaces it (QD3). */
  readonly waitingItemId: string | undefined;
  readonly waitingDelete: boolean;
  /** The payee, or the type's name, for the head. */
  readonly name: string;
  readonly onDelete: (() => void) | undefined;
}

interface FormProps {
  readonly choices: Choices;
  readonly inbox: Outbox;
  readonly onClose: () => void;
  readonly initialProposal: Proposal | undefined;
  readonly replaces: string | undefined;
  readonly replacesState: Entry["state"] | undefined;
  readonly reason: string | null | undefined;
  readonly edit: EditContext | undefined;
  /** Review mode: the reason the row is flagged for; its word starts active. */
  readonly reviewReason: string | undefined;
  readonly today: string;
  readonly cancel: { current: () => boolean | undefined };
}

type FieldError = { readonly field: EntryField | null; readonly message: MessageKey; readonly leg?: number | undefined };

export function Form({ choices, inbox, onClose, initialProposal, replaces, replacesState, reason, edit, reviewReason, today, cancel }: FormProps) {
  const entryMode = initialProposal !== undefined;
  const [draft, setDraft] = useState<EntryDraft>(() =>
    edit !== undefined ? edit.initial : initialProposal === undefined ? emptyDraft("expense", choices, today) : prefill(initialProposal, choices),
  );
  const [changesOpen, setChangesOpen] = useState(false);
  const [active, setActive] = useState<Slot | null>(null);
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState(0);
  const [error, setError] = useState<FieldError | null>(null);
  const [suggested, setSuggested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState(0);
  const [addAnother, setAddAnother] = useState(addAnotherKept);
  // Whether the arrow keys moved the highlight: Enter on an untouched, empty word keeps its value.
  const moved = useRef(false);
  // An entry the phone refused opens on the word it refused (the reason says which).
  const refusedWord = reason === undefined || reason === null ? null : slotOfReason(reason);
  const [refused, setRefused] = useState<Slot | null>(refusedWord);
  // Review mode starts on the word that answers the reason (QD7), when the row's sentence has it.
  const reviewWordOf = reviewReason === undefined ? null : slotOfReview(reviewReason);
  const reviewWord = reviewWordOf !== null && edit !== undefined && slotsFor(edit.initial.type, isCrossCurrency(edit.initial, choices)).includes(reviewWordOf) ? reviewWordOf : null;
  const startWord = refusedWord ?? reviewWord;
  const pendingFocus = useRef<string | null>(startWord === null ? "qe-amount" : null);
  // Edit mode starts on the amount with its text selected.
  const selectAmount = useRef(edit !== undefined);
  // After the commit, before paint: a focus request is met in the render that asks for it.
  useLayoutEffect(() => {
    if (pendingFocus.current !== null) {
      const target = document.getElementById(pendingFocus.current);
      target?.focus();
      if (selectAmount.current && target instanceof HTMLInputElement && target.id === "qe-amount") {
        target.select();
      }
      selectAmount.current = false;
      pendingFocus.current = null;
    }
  });

  useLayoutEffect(() => {
    if (startWord !== null) {
      activate(startWord);
    }
  }, []);

  const { type } = draft;
  const account = choices.accounts.find((a) => a.id === draft.accountId);
  const currency = account?.currency ?? "";
  const cross = isCrossCurrency(draft, choices);
  const slots = slotsFor(type, cross);
  // A receipt keeps the currency (E6): only accounts in the original's currency are offered.
  const lockedCurrency = edit?.rules.currencyLocked != null ? (choices.accounts.find((a) => a.id === edit.original.accountId)?.currency ?? null) : null;
  const context = { today, locale: language, query: active === "toAmount" ? "" : query, lockedCurrency };
  const options: readonly Option[] = active === null ? [] : optionsFor(active, draft, choices, context);
  const invalid: Slot | null = error?.field == null ? refused : slotOfField(error.field);
  const changed = edit === undefined ? noSlots : changedSlots(edit.original, draft, choices);
  const groups = edit === undefined ? noGroups : changedGroups(edit.original, draft, choices);
  const amountChanged = edit !== undefined && amountKey(edit.original.amount, edit.original.accountId, choices) !== amountKey(draft.amount, draft.accountId, choices);

  cancel.current = () => {
    if (active === null) {
      return undefined;
    }
    closeWord("qe-amount");

    return false;
  };

  const selectedOf = (slot: Slot, d: EntryDraft): string | ReadonlySet<string> | null => {
    switch (slot) {
      case "payee":
        return d.payee.kind === "existing" ? d.payee.id : null;
      case "category":
        return d.categoryId;
      case "account":
        return d.accountId;
      case "toAccount":
        return d.toAccountId;
      case "date":
        return d.date;
      case "tags":
        return new Set(d.tagIds);
      case "toAmount":
        return null;
    }
  };

  function activate(slot: Slot, d: EntryDraft = draft): void {
    const list = optionsFor(slot, d, choices, { today, locale: language, query: "", lockedCurrency });
    const picked = selectedOf(slot, d);
    setActive(slot);
    setQuery(slot === "toAmount" ? d.toAmount : "");
    setHighlighted(typeof picked === "string" ? Math.max(0, list.findIndex((o) => o.id === picked)) : 0);
    moved.current = false;
  }

  function closeWord(focus: string | null): void {
    setActive(null);
    setQuery("");
    pendingFocus.current = focus;
  }

  function change(patch: Partial<EntryDraft>): EntryDraft {
    const next = { ...draft, ...patch };
    setDraft(next);
    setError(null);
    setRefused(null);

    return next;
  }

  /** On to the word after `from` (in the sentence of `d`), or to the note after the last one. */
  function advance(from: Slot, d: EntryDraft, skip?: ReadonlySet<Slot>): void {
    const next = nextSlot(slotsFor(d.type, isCrossCurrency(d, choices)), from, skip);
    if (next === null) {
      closeWord("qe-note");
    } else {
      activate(next, d);
    }
  }

  function chooseType(next: TransactionType): void {
    const offered = accountsFor(next, choices);
    change({
      type: next,
      accountId: offered.some((a) => a.id === draft.accountId) ? draft.accountId : (offered[0]?.id ?? ""),
      categoryId: categoriesFor(next, choices).some((c) => c.id === draft.categoryId) ? draft.categoryId : null,
      split: next === "expense" || next === "income" ? draft.split : [],
      toAccountId: next === "transfer" ? draft.toAccountId : null,
    });
    setSuggested(false);
    closeWord(null);
  }

  function pick(option: Option): void {
    if (active === null) {
      return;
    }
    switch (active) {
      case "payee": {
        const payee = option.id === createOptionId ? ({ kind: "new", name: query.trim() } as const) : ({ kind: "existing", id: option.id } as const);
        const category = payee.kind === "existing" && draft.split.length === 0 ? suggestCategory(payee.id, type, choices) : null;
        const next = change(category === null ? { payee } : { payee, categoryId: category });
        setSuggested(category !== null);
        advance("payee", next, skipAfterPayee(next, choices));
        break;
      }
      case "category": {
        if (option.id === splitOptionId) {
          change({ categoryId: null, split: [{ categoryId: draft.categoryId ?? "", amount: "", note: "" }, { categoryId: "", amount: "", note: "" }] });
          setQuery("");
          setSuggested(false);
          pendingFocus.current = "qe-leg-0-category";
        } else {
          setSuggested(false);
          advance("category", change({ categoryId: option.id, split: [] }));
        }
        break;
      }
      case "account":
        advance("account", change({ accountId: option.id, toAccountId: draft.toAccountId === option.id ? null : draft.toAccountId }));
        break;
      case "toAccount":
        advance("toAccount", change({ toAccountId: option.id }));
        break;
      case "date":
        advance("date", change({ date: option.id }));
        break;
      case "tags":
        change({ tagIds: draft.tagIds.includes(option.id) ? draft.tagIds.filter((id) => id !== option.id) : [...draft.tagIds, option.id] });
        setQuery("");
        break;
      case "toAmount":
        break;
    }
  }

  function onWordInput(text: string): void {
    setQuery(text);
    setHighlighted(0);
    moved.current = false;
    if (active === "toAmount") {
      change({ toAmount: text });
    }
  }

  function onWordKey(event: KeyboardEvent, slot: Slot): void {
    if (event.metaKey || event.ctrlKey) {
      return;
    }
    const typed = query.trim() !== "" && slot !== "toAmount";
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moved.current = true;
      setHighlighted(moveActive(highlighted, event.key === "ArrowDown" ? 1 : -1, options.length));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = options[highlighted];
      if (option !== undefined && (typed || moved.current) && slot !== "toAmount") {
        pick(option);
      } else if (slot === "tags") {
        closeWord("qe-send");
      } else if (!typed) {
        advance(slot, draft);
      }
    } else if (event.key === "Tab") {
      event.preventDefault();
      if (event.shiftKey) {
        const before = slot === "tags" ? null : previousSlot(slots, slot);
        if (slot === "tags") {
          closeWord("qe-note");
        } else if (before === null) {
          closeWord("qe-amount");
        } else {
          activate(before);
        }
      } else if (slot === "tags") {
        closeWord("qe-send");
      } else if (typed && options[highlighted] !== undefined) {
        pick(options[highlighted] as Option);
      } else {
        advance(slot, draft);
      }
    }
  }

  function fail(result: FieldError): void {
    setError(result);
    const slot = result.field === null ? null : slotOfField(result.field);
    if (slot !== null) {
      activate(slot);
      if (result.field === "split") {
        pendingFocus.current = `qe-leg-${String(result.leg ?? 0)}-${result.leg === undefined ? "category" : "amount"}`;
      }
    } else if (result.field === "amount" || result.field === "note") {
      closeWord(result.field === "amount" ? "qe-amount" : "qe-note");
    }
  }

  /** Edit mode: the groups that differ become an update; a waiting one is taken back first (QD3). */
  async function sendChange(context: EditContext): Promise<void> {
    if (busy || groups.size === 0) {
      return;
    }
    const result = buildChange(context.row, context.original, draft, choices, today, context.rules);
    if (!result.ok) {
      fail({ field: result.field, message: result.message, leg: result.leg });

      return;
    }
    setError(null);
    setBusy(true);
    try {
      let taken: string | undefined;
      let tooLate = false;
      if (context.waitingItemId !== undefined) {
        // Only now does the waiting change come back; Cancel left it where it was.
        const back = await inbox.edit(context.waitingItemId);
        if (back.change?.type === "update") {
          taken = context.waitingItemId;
        } else {
          tooLate = true;
        }
      }
      const sent = await inbox.propose(result.change, taken);
      showToast(
        taken === undefined
          ? { message: tooLate ? t("outbox.tooLate") : t(reviewReason === undefined ? "edit.sent" : "review.sent"), undo: () => undoSent(inbox, [sent.itemId]) }
          : { message: t("toast.replaced") },
      );
      onClose();

      return;
    } catch {
      setError({ field: null, message: "entry.failed" });
    }
    setBusy(false);
  }

  async function send(): Promise<void> {
    if (edit !== undefined) {
      return sendChange(edit);
    }
    if (busy) {
      return;
    }
    const result = buildProposal(draft, choices, today);
    if (!result.ok) {
      fail({ field: result.field, message: result.message, leg: result.leg });

      return;
    }
    setError(null);
    setBusy(true);
    try {
      // Only now does the waiting entry come back (QD3); Cancel left it where it was. If the phone
      // already took it (`proposal: null`), the new entry stands alone and the toast says so. A
      // failed withdrawal rejects and stops the send so we never post a duplicate (F-12).
      let taken = replaces;
      let tooLate = false;
      if (replaces !== undefined) {
        const back = await inbox.edit(replaces);
        if (back.proposal === null) {
          taken = undefined;
          tooLate = true;
        }
      }
      const sent = await inbox.propose(result.proposal, taken);
      if (taken === undefined) {
        showToast({ message: tooLate ? t("outbox.tooLate") : t("entry.sent"), undo: () => undoSent(inbox, [sent.itemId]) });
      } else {
        showToast({ message: t("toast.replaced") });
      }
      if (!entryMode && addAnother) {
        // Keep the type, the date and the account; clear the rest for the next entry.
        setDraft({ ...emptyDraft(type, choices, today), date: draft.date, accountId: draft.accountId });
        setAdded(added + 1);
        setSuggested(false);
        closeWord("qe-amount");
      } else {
        onClose();
      }
    } catch {
      setError({ field: null, message: "entry.failed" });
    }
    setBusy(false);
  }

  const positive = type === "income" || type === "refund";
  // Edit mode offers the types of the row's kind, or just its own when a receipt or a link locks it.
  const offered = edit === undefined ? entryTypes : edit.rules.typeLocked !== null ? [edit.original.type] : typesFor(edit.original.type);
  const lockedWhy = edit === undefined ? undefined : t(edit.rules.typeLocked ?? "edit.error.typeChange");
  const context_text =
    edit !== undefined
      ? t("quick.context.edit", { title: edit.name, date: formatDate(edit.row.transaction.transaction_date, language) })
      : entryMode
        ? t("quick.context.entry")
        : t("quick.context.new");
  const groupLines = edit !== undefined && changesOpen && groups.size > 0 ? describeChanges(edit.row, edit.original, draft, choices, today, edit.rules) : [];
  const lock = edit?.rules.typeLocked ?? edit?.rules.currencyLocked ?? null;
  const describedBy = error === null ? undefined : "qe-error";
  const splitting = draft.split.length > 0;
  const noteInvalid = error?.field === "note";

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
      <QeHead
        types={offered}
        type={type}
        lockedWhy={lockedWhy}
        context={context_text}
        onType={chooseType}
        onClose={onClose}
      />
      <div class="qe-main">
        {edit?.waitingItemId !== undefined && (
          <Banner kind="warn" icon="clock" id="qe-waiting-banner">
            {t("quick.banner.waitingUpdate")}
          </Banner>
        )}
        {edit?.waitingDelete === true && (
          <Banner kind="warn" icon="clock" id="qe-waiting-delete">
            {t("quick.banner.waitingDelete")}
          </Banner>
        )}
        {reviewReason !== undefined && (
          <Banner kind="review" icon="flag" id="qe-review-banner">
            {t("quick.banner.review", { reason: reasonTitle(reviewReason), hint: t(reviewHintKey(reviewReason)) })}
          </Banner>
        )}
        {replaces !== undefined && replacesState !== undefined && (
          <EntryBanner state={replacesState} reason={reason ?? null} />
        )}
        {lock !== null && (
          <Banner kind="info" icon="lock" id="qe-lock-banner">
            {t(lock)}
          </Banner>
        )}
        <div class={`qe-amount${error?.field === "amount" ? " bad" : ""}${amountChanged ? " changed" : ""}`}>
          <span class={`qe-sign${positive ? " pos" : ""}`} aria-hidden="true">
            {positive ? "+" : "−"}
          </span>
          <span class="qe-symbol" aria-hidden="true">
            {currencySymbol(currency, language)}
          </span>
          <input
            id="qe-amount"
            type="text"
            inputMode="decimal"
            autocomplete="off"
            placeholder="0.00"
            aria-label={t("entry.amount", { currency })}
            aria-invalid={error?.field === "amount"}
            aria-describedby={error?.field === "amount" ? describedBy : undefined}
            value={draft.amount}
            onFocus={() => {
              if (active !== null) {
                closeWord(null);
              }
            }}
            onInput={(event) => {
              change({ amount: event.currentTarget.value });
            }}
            onKeyDown={(event) => {
              if (!event.metaKey && !event.ctrlKey && (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey))) {
                event.preventDefault();
                const first = slots[0];
                if (first !== undefined) {
                  activate(first);
                }
              }
            }}
          />
          {edit !== undefined && amountChanged ? (
            <span class="qe-was" id="qe-amount-was">
              {t("quick.was", { value: edit.original.amount })}
            </span>
          ) : (
            <span class="qe-code">{currency}</span>
          )}
        </div>
        <Sentence
          draft={draft}
          choices={choices}
          today={today}
          active={active}
          inputValue={query}
          highlighted={highlighted}
          invalid={invalid}
          suggested={suggested}
          describedBy={describedBy}
          original={edit?.original}
          changed={changed}
          onActivate={(slot) => {
            activate(slot);
          }}
          onInput={onWordInput}
          onKeyDown={onWordKey}
        />
        <p class="qe-error" id="qe-error" role="alert">
          {error === null ? "" : t(error.message)}
        </p>
        <div class="qe-line">
          <span class="qe-note-icon" aria-hidden="true">
            <Icon name="note" size={16} />
          </span>
          <input
            id="qe-note"
            class={`qe-note${groups.has("note") ? " changed" : ""}`}
            type="text"
            autocomplete="off"
            placeholder={t("entry.note")}
            aria-label={t("entry.note")}
            aria-invalid={noteInvalid}
            aria-describedby={noteInvalid ? describedBy : undefined}
            value={draft.note}
            onFocus={() => {
              if (active !== null) {
                closeWord(null);
              }
            }}
            onInput={(event) => {
              change({ note: event.currentTarget.value });
            }}
            onKeyDown={(event) => {
              if (event.metaKey || event.ctrlKey) {
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                void send();
              } else if (event.key === "Tab" && event.shiftKey && slots.length > 0) {
                event.preventDefault();
                activate(slots[slots.length - 1] as Slot);
              }
            }}
          />
          {draft.tagIds.map((id) => {
            const name = choices.tags.find((tag) => tag.id === id)?.name ?? "";

            return (
              <span key={id} class="qe-tag" data-tag-id={id}>
                #{name}
                <button
                  type="button"
                  data-untag={id}
                  aria-label={t("quick.removeTag", { tag: name })}
                  onClick={() => {
                    change({ tagIds: draft.tagIds.filter((tag) => tag !== id) });
                  }}
                >
                  <Icon name="x" size={12} />
                </button>
              </span>
            );
          })}
          {active === "tags" ? (
            <ActiveWord slot="tags" name={t("quick.word.tag")} value={query} activeId={undefined} invalid={error?.field === "tags"} describedBy={describedBy} onInput={onWordInput} onKeyDown={onWordKey} />
          ) : (
            <button
              type="button"
              class={`qe-addtag${error?.field === "tags" ? " bad" : ""}${changed.has("tags") ? " changed" : ""}`}
              id="qe-word-tags"
              data-word="tags"
              data-changed={changed.has("tags") ? "true" : "false"}
              title={changed.has("tags") && edit !== undefined ? t("quick.was", { value: wordText("tags", edit.original, choices, { today, locale: language }) || t("describe.none") }) : undefined}
              aria-invalid={error?.field === "tags"}
              aria-label={t("quick.word.tag")}
              onClick={() => {
                activate("tags");
              }}
            >
              <Icon name="tag" size={13} />
              {draft.tagIds.length === 0 && t("quick.word.tag")}
            </button>
          )}
        </div>
      </div>
      {active !== null &&
        (active === "category" && splitting ? (
          <div class="qe-options">
            <SplitWords
              legs={draft.split}
              categories={categoriesFor(type, choices)}
              amount={draft.amount}
              currency={currency}
              invalidLeg={error?.field === "split" ? error.leg : undefined}
              onChange={(split) => {
                change({ split, categoryId: null });
              }}
              onStop={() => {
                change({ split: [], categoryId: draft.split[0]?.categoryId || null });
                activate("category", { ...draft, split: [], categoryId: draft.split[0]?.categoryId || null });
              }}
              onDone={() => {
                advance("category", draft);
              }}
            />
          </div>
        ) : (
          <OptionsPanel
            slot={active}
            draft={draft}
            options={options}
            selected={selectedOf(active, draft)}
            highlighted={highlighted}
            today={today}
            lockedCurrency={lockedCurrency}
            onPick={pick}
            onOtherDate={(date) => {
              advance("date", change({ date }));
            }}
          />
        ))}
      {groupLines.length > 0 && <ChangesList groups={groupLines} onPutBack={(group) => {
        if (edit !== undefined) {
          setDraft(putBack(draft, edit.original, group));
          setError(null);
        }
      }} />}
      <QeFoot
        mode={edit !== undefined ? "edit" : entryMode ? "entry" : "add"}
        onDelete={edit?.onDelete}
        changes={groups.size}
        changesOpen={changesOpen}
        onToggleChanges={() => {
          setChangesOpen(!changesOpen);
        }}
        onCancel={onClose}
        addAnother={addAnother}
        added={added}
        onAddAnother={(on) => {
          addAnotherKept = on;
          setAddAnother(on);
        }}
        sendDisabled={busy || (edit !== undefined && groups.size === 0)}
        onSend={() => {
          void send();
        }}
      />
    </div>
  );
}
