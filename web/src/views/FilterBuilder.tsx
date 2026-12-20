// "Add filter": choose a field, then an operator, then a value; the same form edits a chip that is
// already there. The chips are listed by the view; this file builds or edits one and says what a
// chip reads.
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../app/icons";
import { ledgerFold } from "../db/fold";
import { language } from "../i18n/current";
import { formatCount, formatDate } from "../i18n/format";
import { type MessageKey, t } from "../i18n/i18n";
import {
  type DatePreset,
  type FieldId,
  fieldIds,
  type Filter,
  isComplete,
  type NewFilter,
  type OperatorId,
  operatorsByField,
  transactionTypes,
} from "./filters";
import type { Option, Options } from "./transactionsQuery";

const fieldKeys: Readonly<Record<FieldId, MessageKey>> = {
  date: "transactions.field.date",
  account: "transactions.field.account",
  category: "transactions.field.category",
  payee: "transactions.field.payee",
  amount: "transactions.field.amount",
  note: "transactions.field.note",
  tag: "transactions.field.tag",
  type: "transactions.field.type",
  currency: "transactions.field.currency",
};

const operatorKeys: Readonly<Record<OperatorId, MessageKey>> = {
  is: "transactions.op.is",
  before: "transactions.op.before",
  after: "transactions.op.after",
  between: "transactions.op.between",
  oneOf: "transactions.op.oneOf",
  notOneOf: "transactions.op.notOneOf",
  uncategorized: "transactions.op.uncategorized",
  contains: "transactions.op.contains",
  doesNotContain: "transactions.op.doesNotContain",
  equals: "transactions.op.equals",
  moreThan: "transactions.op.moreThan",
  lessThan: "transactions.op.lessThan",
  hasAny: "transactions.op.hasAny",
  hasNone: "transactions.op.hasNone",
};

const typeKeys = {
  expense: "transactions.type.expense",
  income: "transactions.type.income",
  refund: "transactions.type.refund",
  transfer: "transactions.type.transfer",
  balance_adjustment: "transactions.type.balance_adjustment",
  opening_balance: "transactions.type.opening_balance",
} as const satisfies Record<(typeof transactionTypes)[number], MessageKey>;

const presetKeys: Readonly<Record<DatePreset, MessageKey>> = {
  thisMonth: "transactions.preset.thisMonth",
  lastMonth: "transactions.preset.lastMonth",
  last3Months: "transactions.preset.last3Months",
  thisYear: "transactions.preset.thisYear",
};

export const typeLabel = (type: string): string => (type in typeKeys ? t(typeKeys[type as keyof typeof typeKeys]) : type);

export const presetLabel = (preset: DatePreset): string => t(presetKeys[preset]);

/** What a chip says, for example "Category is one of Groceries, Household". */
export function filterText(filter: Filter): string {
  const field = t(fieldKeys[filter.field]);
  if (filter.preset !== undefined) {
    return t("transactions.chipNoValue", { field, operator: t(presetKeys[filter.preset]) });
  }
  if (filter.fromRoute === true) {
    return t("transactions.chip", { field, operator: t("transactions.op.is"), value: filter.labels?.[0] ?? filter.values[0] ?? "" });
  }
  const operator = t(operatorKeys[filter.op]);
  if (filter.op === "uncategorized") {
    return t("transactions.chipNoValue", { field, operator });
  }
  const shown = (filter.labels ?? filter.values).map((value, index) => {
    switch (filter.field) {
      case "date":
        return formatDate(filter.values[index] ?? value, language);
      case "type":
        return typeLabel(value);
      default:
        return value;
    }
  });
  const value =
    filter.op === "between"
      ? t("transactions.between", { from: shown[0] ?? "", to: shown[1] ?? "" })
      : new Intl.ListFormat(language, { type: "disjunction" }).format(shown);

  return t("transactions.chip", { field, operator, value });
}

const idFields = ["account", "category", "payee", "tag"] as const;
type IdField = (typeof idFields)[number];

function isIdField(field: FieldId): field is IdField {
  return (idFields as readonly string[]).includes(field);
}

function choicesFor(field: FieldId, options: Options): readonly Option[] {
  switch (field) {
    case "account":
      return options.accounts;
    case "category":
      return options.categories;
    case "payee":
      return options.payees;
    case "tag":
      return options.tags;
    case "currency":
      return options.currencies;
    case "type":
      return transactionTypes.map((type) => ({ id: type, name: typeLabel(type) }));
    default:
      return [];
  }
}

interface Props {
  readonly options: Options;
  /** The filter being edited; absent when a new one is being built. */
  readonly initial?: Filter | undefined;
  readonly onSave: (filter: NewFilter) => void;
  readonly onClose: () => void;
}

/** Above this many choices, a find box narrows the list (payees run into the hundreds). */
const findThreshold = 8;

export function FilterBuilder({ options, initial, onSave, onClose }: Props) {
  const [field, setField] = useState<FieldId | "">(initial?.field ?? "");
  const [op, setOp] = useState<OperatorId | "">(initial?.op ?? "");
  const [values, setValues] = useState<readonly string[]>(initial?.values ?? []);
  const [find, setFind] = useState("");
  const fieldSelect = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    fieldSelect.current?.focus();
  }, []);

  const chooseField = (next: FieldId | ""): void => {
    setField(next);
    setOp(next === "" ? "" : operatorsByField[next][0]);
    setValues([]);
    setFind("");
  };
  const chooseOp = (next: OperatorId | ""): void => {
    setOp(next);
    setValues([]);
  };
  const setValueAt = (index: number, value: string): void => {
    // No holes: a value typed in the second box before the first leaves "" in the first.
    const next = Array.from({ length: Math.max(values.length, index + 1) }, (_, i) => values[i] ?? "");
    next[index] = value;
    setValues(next);
  };
  const toggle = (id: string): void => {
    setValues(values.includes(id) ? values.filter((v) => v !== id) : [...values, id]);
  };

  const draft: NewFilter | null = field === "" || op === "" ? null : { field, op, values };
  const complete = draft !== null && isComplete(draft);

  const submit = (event: Event): void => {
    event.preventDefault();
    if (draft === null || !complete) {
      return;
    }
    if (isIdField(draft.field)) {
      const names = choicesFor(draft.field, options);
      onSave({ ...draft, labels: draft.values.map((id) => names.find((o) => o.id === id)?.name ?? id) });
    } else {
      onSave(draft);
    }
    onClose();
  };

  const operators = field === "" ? [] : operatorsByField[field];
  const multi = field !== "" && (op === "oneOf" || op === "notOneOf" || op === "hasAny" || op === "hasNone");
  const textual = op === "contains" || op === "doesNotContain";
  const choices = field === "" ? [] : choicesFor(field, options);
  const needle = ledgerFold(find.trim());
  const shownChoices = needle === "" ? choices : choices.filter((o) => ledgerFold(o.name).includes(needle));
  const heading = initial === undefined ? t("transactions.builder.heading") : t("transactions.builder.editHeading");

  return (
    <form class="filter-builder" id="filter-builder" aria-labelledby="filter-builder-heading" onSubmit={submit}>
      <h3 id="filter-builder-heading">{heading}</h3>
      <div class="builder-row">
        <div class="field">
          <label for="filter-field">{t("transactions.builder.field")}</label>
          <select
            id="filter-field"
            ref={fieldSelect}
            value={field}
            onChange={(event) => {
              chooseField(event.currentTarget.value as FieldId | "");
            }}
          >
            <option value="">{t("transactions.builder.choose")}</option>
            {fieldIds.map((id) => (
              <option key={id} value={id}>
                {t(fieldKeys[id])}
              </option>
            ))}
          </select>
        </div>
        {field !== "" && (
          <div class="field">
            <label for="filter-operator">{t("transactions.builder.operator")}</label>
            <select
              id="filter-operator"
              value={op}
              onChange={(event) => {
                chooseOp(event.currentTarget.value as OperatorId | "");
              }}
            >
              {operators.map((id) => (
                <option key={id} value={id}>
                  {t(operatorKeys[id])}
                </option>
              ))}
            </select>
          </div>
        )}
        {field === "date" && op !== "" && (
          <>
            <div class="field">
              <label for="filter-value-0">{op === "between" ? t("transactions.builder.from") : t("transactions.builder.value")}</label>
              <input id="filter-value-0" type="date" value={values[0] ?? ""} onInput={(e) => { setValueAt(0, e.currentTarget.value); }} />
            </div>
            {op === "between" && (
              <div class="field">
                <label for="filter-value-1">{t("transactions.builder.to")}</label>
                <input id="filter-value-1" type="date" value={values[1] ?? ""} onInput={(e) => { setValueAt(1, e.currentTarget.value); }} />
              </div>
            )}
          </>
        )}
        {field === "amount" && op !== "" && (
          <>
            <div class="field">
              <label for="filter-value-0">{op === "between" ? t("transactions.builder.from") : t("transactions.builder.value")}</label>
              <input id="filter-value-0" type="text" inputMode="decimal" autocomplete="off" value={values[0] ?? ""} onInput={(e) => { setValueAt(0, e.currentTarget.value); }} />
            </div>
            {op === "between" && (
              <div class="field">
                <label for="filter-value-1">{t("transactions.builder.to")}</label>
                <input id="filter-value-1" type="text" inputMode="decimal" autocomplete="off" value={values[1] ?? ""} onInput={(e) => { setValueAt(1, e.currentTarget.value); }} />
              </div>
            )}
          </>
        )}
        {textual ? (
          <div class="field grow">
            <label for="filter-value-0">{t("transactions.builder.value")}</label>
            <input id="filter-value-0" type="text" autocomplete="off" value={values[0] ?? ""} onInput={(e) => { setValueAt(0, e.currentTarget.value); }} />
          </div>
        ) : null}
        {field === "currency" && (
          <div class="field">
            <label for="filter-value-0">{t("transactions.builder.value")}</label>
            <select id="filter-value-0" value={values[0] ?? ""} onChange={(e) => { setValues(e.currentTarget.value === "" ? [] : [e.currentTarget.value]); }}>
              <option value="">{t("transactions.builder.choose")}</option>
              {options.currencies.map((currency) => (
                <option key={currency.id} value={currency.id}>
                  {currency.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {field === "amount" && op !== "" && <p class="hint">{t("transactions.builder.amountHint")}</p>}
      {multi && (
        <fieldset class="field filter-choices">
          <legend>
            {t("transactions.builder.values")}
            {values.length > 0 && <span class="muted"> · {t("transactions.builder.selected", { count: formatCount(values.length, language) })}</span>}
          </legend>
          {choices.length > findThreshold && (
            <div class="field search-field choice-find">
              <label for="filter-find" class="visually-hidden">
                {t("transactions.builder.find")}
              </label>
              <Icon name="search" size={16} />
              <input
                id="filter-find"
                type="search"
                autocomplete="off"
                placeholder={t("transactions.builder.find")}
                value={find}
                onInput={(e) => {
                  setFind(e.currentTarget.value);
                }}
              />
            </div>
          )}
          {choices.length === 0 && <p>{t("transactions.builder.none")}</p>}
          {choices.length > 0 && shownChoices.length === 0 && <p class="hint">{t("transactions.builder.noMatch")}</p>}
          <div class="choice-grid">
            {shownChoices.map((option) => {
              // The id is the option's place in the full list, so it stays put while the find box narrows it.
              const id = `filter-choice-${String(choices.indexOf(option))}`;

              return (
                <label key={option.id} class="choice" for={id}>
                  <input
                    id={id}
                    type="checkbox"
                    value={option.id}
                    checked={values.includes(option.id)}
                    onChange={() => {
                      toggle(option.id);
                    }}
                  />
                  <span>{option.name}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
      <div class="actions">
        <button type="submit" id="filter-add" disabled={!complete}>
          {initial === undefined ? t("transactions.builder.add") : t("transactions.builder.save")}
        </button>
        <button type="button" class="secondary" id="filter-cancel" onClick={onClose}>
          {t("transactions.builder.cancel")}
        </button>
      </div>
    </form>
  );
}
