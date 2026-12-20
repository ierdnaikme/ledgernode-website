// The picked transaction beside the Needs review list. It names the reason, says
// where it is in the list ("2 of 7", with previous and next), shows what the transaction is, and
// offers the answers for its reason as large choices: the RD10 hint first, then "Another …", which
// opens the existing picker. A transaction with a waiting answer or change shows what waits and
// Withdraw instead. "Open in quick entry" opens the palette and "Skip for now" moves on. The view owns
// the sending and the selection; this detail only collects the choice.
import { useState } from "preact/hooks";
import { Icon } from "../app/icons";
import { language } from "../i18n/current";
import { formatDate, formatMoney } from "../i18n/format";
import { type MessageKey, t } from "../i18n/i18n";
import { ledgerFold } from "../db/fold";
import { type Choices, type Query, categoriesFor, localToday } from "../entry/entryModel";
import { markerText } from "../edit/kinds";
import type { PendingChange } from "../inbox/pending";
import type { TransactionType } from "../spec/proposal";
import { addDays, dateText } from "../quick/words";
import { type Option } from "../ui/OptionList";
import { PickerPopover } from "../ui/PickerPopover";
import { useAsync } from "../views/useAsync";
import { type Compared, type ComparedField, type Twin, comparedFields, differingFields } from "./duplicateTwins";
import type { Answer } from "./reviewActions";
import { type ReviewItem, isKnownReason, reasonTitle, reviewHintKey } from "./reviewData";
import { categoryHints, dateChoices, payeeHints } from "./reviewHints";

/** What the website may do under each kind in `accepts`. */
export interface Capabilities {
  readonly update: boolean;
  readonly review: boolean;
  readonly delete: boolean;
}

/** An answer or change of this browser that waits for the phone: what it says, and the item to withdraw. */
export interface WaitingAnswer {
  readonly itemId: string;
  readonly what: string;
}

interface Props {
  readonly item: ReviewItem;
  readonly choices: Choices;
  readonly caps: Capabilities;
  readonly pending: readonly PendingChange[];
  readonly waiting: WaitingAnswer | null;
  readonly twins: readonly Twin[] | undefined;
  readonly status: string | null;
  readonly today?: string | undefined;
  /** For the hints (RD10); `revision` reloads them after an ingest. */
  readonly query: Query;
  readonly revision: number;
  /** Where the transaction is among the shown rows, or null when a chip hides it. */
  readonly position: { readonly index: number; readonly total: number } | null;
  readonly onStep: (delta: -1 | 1) => void;
  readonly onSkip: () => void;
  readonly onAnswer: (answer: Answer) => void;
  readonly onDelete: () => void;
  readonly onOpen: () => void;
  readonly onWithdraw: (itemId: string) => void;
}

type Word = "category" | "payee" | "date";
const pickerDays = 14;

interface Hints {
  readonly categories: Awaited<ReturnType<typeof categoryHints>> | null;
  readonly payees: Awaited<ReturnType<typeof payeeHints>>;
}

async function loadHints(query: Query, item: ReviewItem, choices: Choices, today: string): Promise<Hints> {
  switch (item.reason) {
    case "uncategorized":
    case "suggested_new_category":
      return { categories: await categoryHints(query, item, choices, today), payees: [] };
    case "missing_payee":
      return { categories: null, payees: await payeeHints(query, item, choices, today) };
    default:
      return { categories: null, payees: [] };
  }
}

/** The label above the choices, per reason; a reason with none shows its buttons alone. */
const choiceLabels: Readonly<Partial<Record<string, MessageKey>>> = {
  uncategorized: "review.fileUnder",
  suggested_new_category: "review.fileUnder",
  missing_payee: "review.paidTo",
  low_confidence_date: "review.fact.date",
};

const fieldKeys = {
  date: "review.fact.date",
  payee: "review.fact.payee",
  amount: "review.fact.amount",
  account: "review.fact.account",
  category: "review.fact.category",
  note: "review.fact.note",
  source: "review.fact.source",
} as const satisfies Record<ComparedField, MessageKey>;

const sourceKeys: Readonly<Record<string, MessageKey>> = {
  manual: "review.source.manual",
  voice: "review.source.voice",
  csv_import: "review.source.csv_import",
  bank_import: "review.source.bank_import",
  connector_import: "review.source.connector_import",
};

/** A field of one side, in words; an empty field is a dash. */
function fieldText(side: Compared, field: ComparedField): string {
  const text = ((): string => {
    switch (field) {
      case "date":
        return formatDate(side.date, language);
      case "payee":
        return side.payeeName ?? "";
      case "amount":
        return formatMoney(side.signedMinor, side.currency, language);
      case "account":
        return side.accountName;
      case "category":
        return side.isSplit ? t("transactions.split") : (side.categoryName ?? "");
      case "note":
        return side.note ?? "";
      case "source": {
        const key = sourceKeys[side.source];
        return key === undefined ? t("review.source.other") : t(key);
      }
    }
  })();

  return text === "" ? "—" : text;
}

/**
 * A possible duplicate beside its likely twin, field by field (R17). The fields that differ are
 * marked, in words for assistive technology too. Only the first twin is compared; the others are
 * counted.
 */
function Comparison({ item, twins }: { readonly item: ReviewItem; readonly twins: readonly Twin[] }) {
  const twin = twins[0];
  if (twin === undefined) {
    return (
      <p class="hint rd-phone" data-twins={item.id}>
        <Icon name="copy" size={13} /> {t("review.noTwins")}
      </p>
    );
  }
  const differs = differingFields(item, twin);

  return (
    <div class="rd-compare-box" data-twins={item.id}>
      <table class="rd-compare" id="review-compare" data-twin={twin.id}>
        <caption>{differs.size === 0 ? t("review.compare.same") : t("review.compare.caption")}</caption>
        <thead>
          <tr>
            <th scope="col">
              <span class="visually-hidden">{t("review.compare.field")}</span>
            </th>
            <th scope="col">{t("review.compare.this")}</th>
            <th scope="col">{t("review.compare.twin")}</th>
          </tr>
        </thead>
        <tbody>
          {comparedFields.map((field) => {
            const diff = differs.has(field);

            return (
              <tr key={field} data-field={field} class={diff ? "diff" : undefined}>
                <th scope="row">
                  {t(fieldKeys[field])}
                  {diff && <span class="rd-diff">{t("review.compare.differs")}</span>}
                </th>
                <td>{fieldText(item, field)}</td>
                <td>{fieldText(twin, field)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {twins.length > 1 && <p class="hint">{twins.length === 2 ? t("review.compare.moreOne") : t("review.compare.moreOther", { count: twins.length - 1 })}</p>}
    </div>
  );
}

/** "2 days earlier", "1 day later": how far a date choice is from the transaction's own date. */
function dayShift(day: string, from: string): string {
  let n = 0;
  while (addDays(from, n) < day) {
    n++;
  }
  while (addDays(from, n) > day) {
    n--;
  }
  const size = Math.abs(n);

  return n < 0
    ? size === 1 ? t("review.dayEarlierOne") : t("review.dayEarlierOther", { count: size })
    : size === 1 ? t("review.dayLaterOne") : t("review.dayLaterOther", { count: size });
}

/** One large choice: the main text, and a line under it for a hint or a date. */
function Choice({ main, sub, tint, usual, attrs, onClick }: {
  readonly main: string;
  readonly sub?: string | undefined;
  readonly tint?: string | null | undefined;
  readonly usual?: boolean;
  readonly attrs: Readonly<Record<string, string>>;
  readonly onClick: () => void;
}) {
  return (
    <button type="button" class={`rd-choice${usual === true ? " usual" : ""}`} {...attrs} onClick={onClick}>
      <span class="rd-choice-main">
        {tint !== undefined && <span class={tint === null ? "dot" : `dot tint-${tint}`} aria-hidden="true" />}
        {main}
      </span>
      {sub !== undefined && <span class="rd-choice-sub">{sub}</span>}
    </button>
  );
}

export function ReviewDetail(props: Props) {
  const { item, choices, caps, pending, waiting, twins, status, today, query, revision, position, onStep, onSkip, onAnswer, onDelete, onOpen, onWithdraw } = props;
  const [picking, setPicking] = useState<{ readonly word: Word; readonly anchor: HTMLElement } | null>(null);
  const now = today ?? localToday();
  const hints = useAsync(() => loadHints(query, item, choices, now), [item.id, item.reason, revision, now]);
  const marker = markerText(item.id, pending);
  const title = item.payeeName ?? "";
  const amount = formatMoney(item.signedMinor, item.currency, language);
  const updatable = caps.update && item.type !== "opening_balance" && item.type !== "balance_adjustment";
  const kind: TransactionType = item.type === "income" ? "income" : "expense";
  const categoryName = (id: string | null): string => choices.categories.find((c) => c.id === id)?.name ?? "";
  const ready = hints.status === "ready" ? hints.value : null;

  const another = (word: Word, label: string) => (
    <button
      key={`another-${word}`}
      type="button"
      class={`rd-choice rd-another${picking?.word === word ? " active" : ""}`}
      data-review-word={word}
      aria-haspopup="dialog"
      aria-expanded={picking?.word === word}
      onClick={(event) => {
        setPicking({ word, anchor: event.currentTarget });
      }}
    >
      <span class="rd-choice-main">
        <Icon name="search" size={15} />
        {label}
      </span>
    </button>
  );
  const dismiss = (main: string, sub?: string) => (
    <Choice
      key="dismiss"
      main={main}
      sub={sub}
      attrs={{ "data-action": "dismiss" }}
      onClick={() => {
        onAnswer({ kind: "dismiss", reason: item.reason });
      }}
    />
  );

  const picker = (): preact.JSX.Element | null => {
    if (picking === null) {
      return null;
    }
    const close = (): void => {
      setPicking(null);
    };
    switch (picking.word) {
      case "category": {
        // Uncategorized is not an answer to "file it under": it is the very state the flag names.
        const options: readonly Option[] = categoriesFor(kind, choices)
          .filter((c) => c.systemRole === null)
          .map((c) => ({ id: c.id, label: c.name, tint: c.tint }));

        return (
          <PickerPopover
            anchor={picking.anchor}
            options={options}
            selected={item.categoryId}
            label={t("review.searchCategories")}
            onClose={close}
            onPick={(option) => {
              onAnswer({ kind: "category", categoryId: option.id });
            }}
          />
        );
      }
      case "payee": {
        const options: readonly Option[] = choices.payees.map((p) => ({ id: p.id, label: p.name }));

        return (
          <PickerPopover
            anchor={picking.anchor}
            options={options}
            selected={item.payeeId}
            label={t("review.searchPayees")}
            onClose={close}
            create={{
              label: (name) => t("entry.payeeCreate", { name }),
              onCreate: (name) => {
                // A name that matches an existing payee exactly is that payee, not a second one.
                const same = choices.payees.find((p) => ledgerFold(p.name) === ledgerFold(name));
                onAnswer({ kind: "payee", payee: same === undefined ? { kind: "new", name } : { kind: "existing", id: same.id } });
                close();
              },
            }}
            onPick={(option) => {
              onAnswer({ kind: "payee", payee: { kind: "existing", id: option.id } });
            }}
          />
        );
      }
      case "date": {
        // The days around the transaction's own date, never after today.
        const last = addDays(item.date, 7) < now ? addDays(item.date, 7) : now;
        const days: readonly Option[] = Array.from({ length: pickerDays }, (_, n) => addDays(last, -n)).map((date) => ({
          id: date,
          label: dateText(date, now, language),
          meta: date === now || date === addDays(now, -1) ? formatDate(date, language) : undefined,
        }));

        return (
          <PickerPopover
            anchor={picking.anchor}
            options={days}
            selected={item.date}
            label={t("review.searchDates")}
            onClose={close}
            onPick={(option) => {
              if (option.id !== item.date) {
                onAnswer({ kind: "date", date: option.id });
              }
            }}
          />
        );
      }
    }
  };

  const answers = (): preact.JSX.Element | null => {
    switch (item.reason) {
      case "uncategorized":
      case "suggested_new_category": {
        if (!updatable) {
          return null;
        }
        const usual = ready?.categories?.usual ?? null;

        return (
          <>
            {(ready?.categories?.choices ?? []).map((id) => {
              const category = choices.categories.find((c) => c.id === id);
              const isUsual = usual !== null && usual.categoryId === id;

              return (
                <Choice
                  key={id}
                  main={category?.name ?? ""}
                  tint={category?.tint ?? null}
                  usual={isUsual}
                  sub={isUsual ? t("review.hint.usual", { count: usual.count, total: usual.total }) : undefined}
                  attrs={{ "data-choice": "category", "data-value": id }}
                  onClick={() => {
                    onAnswer({ kind: "category", categoryId: id });
                  }}
                />
              );
            })}
            {another("category", t("review.anotherCategory"))}
          </>
        );
      }
      case "missing_payee": {
        const category = categoryName(item.categoryId);

        return (
          <>
            {updatable &&
              (ready?.payees ?? []).map((hint, index) => (
                <Choice
                  key={hint.payeeId}
                  main={choices.payees.find((p) => p.id === hint.payeeId)?.name ?? ""}
                  usual={index === 0}
                  sub={hint.count === 1 ? t("review.hint.payeeOne", { category }) : t("review.hint.payeeOther", { count: hint.count, category })}
                  attrs={{ "data-choice": "payee", "data-value": hint.payeeId }}
                  onClick={() => {
                    onAnswer({ kind: "payee", payee: { kind: "existing", id: hint.payeeId } });
                  }}
                />
              ))}
            {updatable && another("payee", t("review.anotherPayee"))}
            {caps.review && dismiss(t("review.noPayee"))}
          </>
        );
      }
      case "low_confidence_date":
        return (
          <>
            {dateChoices(item.date, now).map((day) =>
              day === item.date ? (
                caps.review ? (
                  dismiss(t("review.dateRight"), formatDate(day, language))
                ) : null
              ) : updatable ? (
                <Choice
                  key={day}
                  main={dateText(day, now, language)}
                  sub={dayShift(day, item.date)}
                  attrs={{ "data-choice": "date", "data-value": day }}
                  onClick={() => {
                    onAnswer({ kind: "date", date: day });
                  }}
                />
              ) : null,
            )}
            {updatable && another("date", t("review.anotherDay"))}
          </>
        );
      case "possible_duplicate":
        return (
          <>
            {caps.review && dismiss(t("review.notDuplicate"))}
            {caps.delete && (
              <button type="button" class="rd-choice danger" data-action="delete" onClick={onDelete}>
                <span class="rd-choice-main">
                  <Icon name="trash" size={15} />
                  {t("review.deleteThis")}
                </span>
              </button>
            )}
          </>
        );
      case "possible_reconciled_transfer_collision":
        return (
          <p class="hint rd-phone">
            <Icon name="phone" size={13} /> {t("review.checkOnPhone")}
          </p>
        );
      default:
        return isKnownReason(item.reason) ? null : <p class="hint rd-phone">{t("review.generic")}</p>;
    }
  };

  // One compact line under the payee: date, account, category (or "No category"), and the note.
  const category = item.isSplit ? t("transactions.split") : (item.categoryName ?? t("review.noCategory"));
  const meta = [item.accountName, category, item.note ?? ""].filter((part) => part !== "");
  // "Compare it with its likely twin" only when there is one to compare with.
  const noTwin = item.reason === "possible_duplicate" && (twins === undefined || twins.length === 0);
  // An opening balance or a balance adjustment takes no category, payee or date from here: say so
  // instead of a hint that asks for a choice the detail cannot offer.
  const fixedType = item.type === "opening_balance" || item.type === "balance_adjustment";
  const categoryReason = item.reason === "uncategorized" || item.reason === "suggested_new_category";
  const cannot = waiting === null && categoryReason && !updatable;
  const showHint = isKnownReason(item.reason) && item.reason !== "possible_reconciled_transfer_collision" && !noTwin && waiting === null && !cannot;
  const choiceLabel = choiceLabels[item.reason];

  return (
    <div class={`review-detail${waiting === null ? "" : " done"}`} data-transaction-id={item.id} data-reason={item.reason}>
      <div class="rd-head">
        <span class="rd-reason" data-reason={item.reason}>
          {reasonTitle(item.reason)}
        </span>
        {position !== null && (
          <span class="rd-step">
            <span id="review-position">{t("review.position", { index: position.index + 1, total: position.total })}</span>
            <span class="rd-step-gap" />
            <button
              type="button"
              class="round-step"
              data-step="prev"
              disabled={position.index === 0}
              aria-label={t("review.previous")}
              title={t("review.previous")}
              onClick={() => {
                onStep(-1);
              }}
            >
              <Icon name="chevron-up" size={16} />
            </button>
            <button
              type="button"
              class="round-step"
              data-step="next"
              disabled={position.index >= position.total - 1}
              aria-label={t("review.next")}
              title={t("review.next")}
              onClick={() => {
                onStep(1);
              }}
            >
              <Icon name="chevron-down" size={16} />
            </button>
          </span>
        )}
      </div>
      <div class="rd-title">
        <div class="rd-title-text">
          <h3 class={title === "" ? "r-title no-payee" : "r-title"}>
            {marker !== null && (
              <span class="change-marker" data-marker={item.id} role="img" aria-label={marker} title={marker}>
                <Icon name="clock" size={13} />
                <span class="visually-hidden">{marker}</span>
              </span>
            )}
            {title === "" ? t("review.noPayeeShown") : title}
          </h3>
          <p class="rd-meta">
            <span class="r-date">{formatDate(item.date, language)}</span>
            {meta.map((part, index) => (
              <span key={index}> · {part}</span>
            ))}
          </p>
        </div>
        <span class="number r-amount">{amount}</span>
      </div>
      {item.reason === "possible_duplicate" && waiting === null && twins !== undefined && (
        <Comparison item={item} twins={twins} />
      )}
      {showHint && <p class="rd-hint">{t(reviewHintKey(item.reason))}</p>}
      {cannot && (
        <p class="hint rd-phone" id="review-cannot">
          <Icon name="phone" size={13} /> {fixedType ? t(item.type === "opening_balance" ? "review.cannot.opening" : "review.cannot.adjustment") : t("review.noAnswer")}
        </p>
      )}
      {waiting === null ? (
        cannot ? null : (
          <div class="rd-answer">
            {choiceLabel !== undefined && (
              <span class="rd-choice-label" id="review-choice-label">
                {t(choiceLabel)}
              </span>
            )}
            <div class="rd-choices" role="group" aria-label={choiceLabel === undefined ? t("review.choicesLabel") : t(choiceLabel)}>
              {answers()}
            </div>
          </div>
        )
      ) : (
        <div class="rd-waiting">
          <span class="pill-wait" data-waiting={waiting.itemId}>
            <Icon name="clock" size={12} />
            {t("review.waitingAnswer", { what: waiting.what })}
          </span>
          <button
            type="button"
            class="text-button"
            data-action="withdraw"
            onClick={() => {
              onWithdraw(waiting.itemId);
            }}
          >
            {t("review.withdraw")}
          </button>
        </div>
      )}
      {picker()}
      {status !== null && (
        <p role="status" class="hint review-status">
          {status}
        </p>
      )}
      <div class="rd-foot">
        <button type="button" class="secondary sm r-open" data-open onClick={onOpen}>
          <Icon name="pencil" size={14} />
          {t("review.open")}
        </button>
        <button type="button" class="text-button" data-skip onClick={onSkip}>
          {t("review.skip")}
        </button>
        <span class="rd-foot-hint">{t("review.movesOn")}</span>
      </div>
    </div>
  );
}
