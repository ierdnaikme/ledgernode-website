// The split editor of the palette: the options area of the
// category word while a split is active. Legs of category, amount and note, "Add a part", "Don't
// split", "Done", and the line that says what is left to assign. The model checks the sum; this
// only shows it.
import { Icon } from "../app/icons";
import { language } from "../i18n/current";
import { formatMoney } from "../i18n/format";
import { t } from "../i18n/i18n";
import { entryAmount } from "../entry/amount";
import type { CategoryChoice, LegDraft } from "../entry/entryModel";
import { maxLegs } from "../spec/proposal";

interface Props {
  readonly legs: readonly LegDraft[];
  readonly categories: readonly CategoryChoice[];
  /** The entry's amount as typed, and its currency, for the line under the legs. */
  readonly amount: string;
  readonly currency: string;
  readonly onChange: (legs: readonly LegDraft[]) => void;
  readonly onStop: () => void;
  readonly onDone: () => void;
  /** The part an error points at, if any. */
  readonly invalidLeg?: number | undefined;
}

type Left = { readonly kind: "need" } | { readonly kind: "left" | "over" | "sums"; readonly minor: number };

/** What is left of the total after the parts. Pure, for the line under them. */
export function splitLeft(legs: readonly LegDraft[], amount: string, currency: string): Left {
  const total = entryAmount(amount, currency);
  if (total === null || total <= 0) {
    return { kind: "need" };
  }
  const assigned = legs.reduce((sum, leg) => sum + (entryAmount(leg.amount, currency) ?? 0), 0);
  const left = total - assigned;
  if (left === 0) {
    return { kind: "sums", minor: total };
  }

  return left > 0 ? { kind: "left", minor: left } : { kind: "over", minor: -left };
}

function leftText(left: Left, currency: string): string {
  if (left.kind === "need") {
    return t("quick.splitNeedTotal");
  }
  const amount = formatMoney(left.minor, currency, language);

  return left.kind === "left" ? t("quick.splitLeft", { amount }) : left.kind === "over" ? t("quick.splitOver", { amount }) : t("quick.splitAddsUp", { amount });
}

export function SplitWords({ legs, categories, amount, currency, onChange, onStop, onDone, invalidLeg }: Props) {
  const update = (index: number, change: Partial<LegDraft>): void => {
    onChange(legs.map((leg, i) => (i === index ? { ...leg, ...change } : leg)));
  };
  const left = splitLeft(legs, amount, currency);

  return (
    <div class="qe-split" id="qe-split">
      <ol class="qe-legs">
        {legs.map((leg, index) => {
          const part = t("entry.splitPart", { n: index + 1 });
          const invalid = invalidLeg === index;

          return (
            <li key={index} class="qe-leg">
              <select
                id={`qe-leg-${String(index)}-category`}
                aria-label={t("entry.splitCategory", { part })}
                aria-invalid={invalid}
                value={leg.categoryId}
                onChange={(event) => {
                  update(index, { categoryId: event.currentTarget.value });
                }}
              >
                <option value="">{t("entry.choose")}</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <input
                id={`qe-leg-${String(index)}-amount`}
                class="qe-leg-amount"
                type="text"
                inputMode="decimal"
                autocomplete="off"
                placeholder="0.00"
                aria-label={t("entry.splitAmount", { part })}
                aria-invalid={invalid}
                value={leg.amount}
                onInput={(event) => {
                  update(index, { amount: event.currentTarget.value });
                }}
              />
              <input
                id={`qe-leg-${String(index)}-note`}
                class="qe-leg-note"
                type="text"
                autocomplete="off"
                placeholder={t("entry.note")}
                aria-label={t("entry.splitNote", { part })}
                value={leg.note}
                onInput={(event) => {
                  update(index, { note: event.currentTarget.value });
                }}
              />
              <button
                type="button"
                class="icon-button"
                id={`qe-leg-${String(index)}-remove`}
                aria-label={t("entry.splitRemove", { part })}
                disabled={legs.length <= 2}
                onClick={() => {
                  onChange(legs.filter((_, i) => i !== index));
                }}
              >
                <Icon name="x" size={14} />
              </button>
            </li>
          );
        })}
      </ol>
      <div class={`qe-split-foot ${left.kind === "sums" ? "ok" : left.kind === "over" ? "over" : ""}`}>
        <span class="qe-split-left" id="qe-split-left" role="status">
          {left.kind === "sums" && <Icon name="check" size={14} />}
          {leftText(left, currency)}
        </span>
        <button
          type="button"
          class="secondary sm"
          id="qe-leg-add"
          disabled={legs.length >= maxLegs}
          onClick={() => {
            onChange([...legs, { categoryId: "", amount: "", note: "" }]);
          }}
        >
          <Icon name="plus" size={13} />
          {t("entry.splitAdd")}
        </button>
        <button type="button" class="text-button" id="qe-split-stop" onClick={onStop}>
          {t("entry.splitStop")}
        </button>
        <button type="button" class="outline sm" id="qe-split-done" onClick={onDone}>
          {t("quick.splitDone")}
        </button>
      </div>
    </div>
  );
}
