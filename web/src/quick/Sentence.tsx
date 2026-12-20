// The sentence of the palette and the options of its active word. The words come from a catalog template, so a translation can reorder them. A word
// is a button until it is active; then it is a combobox input and its options list below the
// sentence. The palette (QuickEntry.tsx) owns the state; nothing here keeps any.
import { useLayoutEffect, useRef } from "preact/hooks";
import { Icon } from "../app/icons";
import { language } from "../i18n/current";
import { t } from "../i18n/i18n";
import type { Choices, EntryDraft } from "../entry/entryModel";
import { type Option, OptionList, optionId } from "../ui/OptionList";
import { type Slot, isCrossCurrency, sentenceParts, slotName, wordText } from "./words";

interface SentenceProps {
  readonly draft: EntryDraft;
  readonly choices: Choices;
  readonly today: string;
  readonly active: Slot | null;
  /** What the active word's input shows: the typed filter, or the amount received as typed. */
  readonly inputValue: string;
  readonly highlighted: number;
  /** The word a refused field belongs to, marked invalid. */
  readonly invalid: Slot | null;
  /** The category was filled in from the payee's last one (W12). */
  readonly suggested: boolean;
  readonly describedBy: string | undefined;
  /** Edit mode: the values the row had, and the words that differ from them (QD13). */
  readonly original: EntryDraft | undefined;
  readonly changed: ReadonlySet<Slot>;
  readonly onActivate: (slot: Slot) => void;
  readonly onInput: (text: string) => void;
  readonly onKeyDown: (event: KeyboardEvent, slot: Slot) => void;
}

const capitalised = (text: string): string => (text === "" ? text : text.charAt(0).toUpperCase() + text.slice(1));

/** The currency a word names: the amount received is in the destination account's. */
function toCurrency(draft: EntryDraft, choices: Choices): string {
  return choices.accounts.find((a) => a.id === draft.toAccountId)?.currency ?? "";
}

export function Sentence({ draft, choices, today, active, inputValue, highlighted, invalid, suggested, describedBy, original, changed, onActivate, onInput, onKeyDown }: SentenceProps) {
  const cross = isCrossCurrency(draft, choices);
  const context = { today, locale: language };

  return (
    <p class="qe-sentence" id="qe-sentence">
      {sentenceParts(draft.type, cross).map((part, index) => {
        if (part.kind === "text") {
          return (
            <span key={`text-${String(index)}`} class="qe-text">
              {part.text}
            </span>
          );
        }
        const slot = part.name as Slot;
        const name = slotName(slot, toCurrency(draft, choices));
        const text = wordText(slot, draft, choices, context);
        if (active === slot && !(slot === "category" && draft.split.length > 0)) {
          return (
            <ActiveWord
              key={slot}
              slot={slot}
              name={name}
              value={inputValue}
              activeId={highlighted >= 0 && slot !== "toAmount" ? optionId("qe-options", highlighted) : undefined}
              invalid={invalid === slot}
              describedBy={describedBy}
              onInput={onInput}
              onKeyDown={onKeyDown}
            />
          );
        }
        const isChanged = original !== undefined && changed.has(slot);
        const was = isChanged ? wordText(slot, original, choices, context) : "";
        const tint = slot === "category" && draft.categoryId !== null ? choices.categories.find((c) => c.id === draft.categoryId)?.tint : null;

        return (
          <button
            key={slot}
            type="button"
            class={`qe-word${text === "" ? " empty" : ""}${invalid === slot ? " bad" : ""}${active === slot ? " active" : ""}${isChanged ? " changed" : ""}`}
            id={`qe-word-${slot}`}
            data-word={slot}
            data-changed={isChanged ? "true" : "false"}
            title={isChanged ? t("quick.was", { value: was === "" ? t("quick.word.noValue", { word: name }) : was }) : undefined}
            aria-label={`${capitalised(name)}: ${text === "" ? t("quick.word.noValue", { word: name }) : text}`}
            aria-invalid={invalid === slot}
            aria-describedby={invalid === slot ? describedBy : undefined}
            onClick={() => {
              onActivate(slot);
            }}
          >
            {slot === "category" && draft.split.length > 0 && <Icon name="split" size={15} />}
            {tint !== undefined && tint !== null && <span class={`dot tint-${tint}`} aria-hidden="true" />}
            <span class="qe-word-text">{text === "" ? name : text}</span>
            {slot === "category" && suggested && (
              <span class="qe-suggested" title={t("entry.categorySuggested")}>
                <Icon name="check" size={12} />
              </span>
            )}
          </button>
        );
      })}
    </p>
  );
}

export interface ActiveWordProps {
  readonly slot: Slot;
  readonly name: string;
  readonly value: string;
  readonly activeId: string | undefined;
  readonly invalid: boolean;
  readonly describedBy: string | undefined;
  readonly onInput: (text: string) => void;
  readonly onKeyDown: (event: KeyboardEvent, slot: Slot) => void;
}

export function ActiveWord({ slot, name, value, activeId, invalid, describedBy, onInput, onKeyDown }: ActiveWordProps) {
  const input = useRef<HTMLInputElement>(null);
  // Focus once, when the word becomes active; later renders keep the same element (trap T3).
  useLayoutEffect(() => {
    input.current?.focus();
  }, []);

  return (
    <span class="qe-word active" id={`qe-word-${slot}`} data-word={slot}>
      <input
        ref={input}
        id="qe-word-input"
        type="text"
        role="combobox"
        autocomplete="off"
        inputMode={slot === "toAmount" ? "decimal" : undefined}
        placeholder={name}
        aria-label={capitalised(name)}
        aria-expanded="true"
        aria-controls="qe-options"
        aria-activedescendant={activeId}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        value={value}
        onInput={(event) => {
          onInput(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          onKeyDown(event, slot);
        }}
      />
    </span>
  );
}

interface OptionsProps {
  readonly slot: Slot;
  readonly draft: EntryDraft;
  readonly options: readonly Option[];
  readonly selected: string | ReadonlySet<string> | null;
  readonly highlighted: number;
  readonly today: string;
  /** The currency a receipt keeps (E6): only accounts in it are listed. */
  readonly lockedCurrency: string | null;
  readonly onPick: (option: Option) => void;
  readonly onOtherDate: (date: string) => void;
}

function caption(slot: Slot, draft: EntryDraft, lockedCurrency: string | null): string {
  switch (slot) {
    case "payee":
      return t("quick.options.payees");
    case "category":
      return t("quick.options.categoriesOf", { type: t(`entry.type.${draft.type}`) });
    case "account":
      return lockedCurrency === null ? t("quick.options.accounts") : t("quick.options.accountsLocked", { currency: lockedCurrency });
    case "toAccount":
      return t("quick.options.toAccount");
    case "date":
      return t("quick.options.date");
    case "tags":
      return t("quick.options.tags");
    case "toAmount":
      return "";
  }
}

/** The options of the active word, under the sentence; the amount received has none (it is typed). */
export function OptionsPanel({ slot, draft, options, selected, highlighted, today, lockedCurrency, onPick, onOtherDate }: OptionsProps) {
  if (slot === "toAmount") {
    return null;
  }

  return (
    <div class="qe-options">
      <p class="qe-caption">{caption(slot, draft, lockedCurrency)}</p>
      <OptionList options={options} selected={selected} active={highlighted} multi={slot === "tags"} label={caption(slot, draft, lockedCurrency)} onPick={onPick} />
      {slot === "date" && (
        <div class="qe-other-date">
          <label for="qe-other-date">{t("quick.options.otherDate")}</label>
          <input
            id="qe-other-date"
            type="date"
            max={today}
            value={draft.date}
            onChange={(event) => {
              if (event.currentTarget.value !== "") {
                onOtherDate(event.currentTarget.value);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}
