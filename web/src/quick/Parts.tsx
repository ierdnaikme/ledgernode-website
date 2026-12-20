// The parts of the palette that hold no state of the sentence: the head, the footer, the banners,
// the list of changes, and the delete and blocked views. QuickEntry.tsx owns the state; these only draw it.
import type { ComponentChildren } from "preact";
import { Icon, type IconName } from "../app/icons";
import type { Group } from "../entry/entryModel";
import type { Entry } from "../inbox/client";
import { needsAttention, reasonText } from "../views/WaitingSection";
import { t } from "../i18n/i18n";
import type { TransactionType } from "../spec/proposal";
import type { ChangeGroup } from "./quickLoad";

interface HeadProps {
  readonly types: readonly TransactionType[];
  readonly type: TransactionType;
  /** Why the type cannot change, shown on the pill when only one type is offered. */
  readonly lockedWhy: string | undefined;
  readonly context: string;
  readonly onType: (type: TransactionType) => void;
  readonly onClose: () => void;
}

export function QeHead({ types, type, lockedWhy, context, onType, onClose }: HeadProps) {
  return (
    <div class="qe-head">
      {types.length === 1 ? (
        <span class="qe-locked" id="qe-type-locked" data-type={type} title={lockedWhy}>
          <Icon name="lock" size={13} />
          {t(`entry.type.${type}`)}
        </span>
      ) : (
        <div class="qe-types" role="radiogroup" aria-label={t("entry.type")}>
          {types.map((option) => (
            <button
              key={option}
              type="button"
              role="radio"
              id={`qe-type-${option}`}
              aria-checked={option === type}
              onClick={() => {
                onType(option);
              }}
            >
              {t(`entry.type.${option}`)}
            </button>
          ))}
        </div>
      )}
      <span class="qe-context">{context}</span>
      <button type="button" class="icon-button" id="qe-close" aria-label={t("quick.close")} title={t("quick.close")} onClick={onClose}>
        <Icon name="x" size={17} />
      </button>
    </div>
  );
}

export function Banner({ kind, icon, children, id }: { readonly kind: "warn" | "info" | "neg" | "review"; readonly icon: IconName; readonly children: ComponentChildren; readonly id?: string }) {
  return (
    <div class={`qe-banner ${kind}`} id={id}>
      <Icon name={icon} size={15} />
      <span>{children}</span>
    </div>
  );
}

/** What the palette says about the waiting entry it corrects: still waiting, not added, or withdrawn. */
export function EntryBanner({ state, reason }: { readonly state: Entry["state"]; readonly reason: string | null }) {
  if (state === "withdrawn") {
    return (
      <Banner kind="info" icon="undo" id="qe-entry-banner">
        {t("quick.banner.entryWithdrawn")}
      </Banner>
    );
  }
  if (needsAttention({ state })) {
    return (
      <Banner kind="neg" icon="info" id="qe-entry-banner">
        {t("quick.banner.entryNotAdded", { reason: reasonText({ state, reason }) ?? "" })}
      </Banner>
    );
  }

  return (
    <Banner kind="warn" icon="clock" id="qe-entry-banner">
      {t("quick.banner.entryWaiting")}
    </Banner>
  );
}

interface FootProps {
  readonly mode: "add" | "entry" | "edit";
  /** Edit mode: opens the delete view; absent when the row cannot be deleted. */
  readonly onDelete: (() => void) | undefined;
  /** Edit mode: how many groups changed, and the toggle for the list of them. */
  readonly changes: number;
  readonly changesOpen: boolean;
  readonly onToggleChanges: () => void;
  readonly onCancel: () => void;
  readonly addAnother: boolean;
  /** How many entries this open palette has added so far. */
  readonly added: number;
  readonly onAddAnother: (on: boolean) => void;
  readonly sendDisabled: boolean;
  readonly onSend: () => void;
}

/** The footer of the sentence form: the key hints and what the mode offers beside Send. */
export function QeFoot({ mode, onDelete, changes, changesOpen, onToggleChanges, onCancel, addAnother, added, onAddAnother, sendDisabled, onSend }: FootProps) {
  return (
    <div class="qe-foot">
      <KeyHints send={mode === "add" ? t("quick.keys.add") : t("quick.keys.send")} />
      {mode === "edit" && (
        <>
          {onDelete !== undefined && (
            <button type="button" class="icon-button" id="qe-delete" aria-label={t("edit.delete")} title={t("edit.delete")} onClick={onDelete}>
              <Icon name="trash" size={17} />
            </button>
          )}
          {changes > 0 && (
            <button type="button" class="text-button qe-changes-toggle" id="qe-changes" aria-expanded={changesOpen} aria-controls="qe-changes-list" onClick={onToggleChanges}>
              {changes === 1 ? t("quick.changes.one") : t("quick.changes.other", { count: changes })}
            </button>
          )}
        </>
      )}
      {mode === "entry" && (
        <button type="button" class="outline" id="qe-cancel" onClick={onCancel}>
          {t("quick.cancel")}
        </button>
      )}
      {mode === "add" && (
        <label class="qe-addmore">
          <input
            type="checkbox"
            id="qe-add-another"
            checked={addAnother}
            onChange={(event) => {
              onAddAnother(event.currentTarget.checked);
            }}
          />
          <span>
            {t("quick.addAnother")}
            {added > 0 && ` · ${added === 1 ? t("quick.sentCount.one") : t("quick.sentCount.other", { count: added })}`}
          </span>
        </label>
      )}
      <button type="button" id="qe-send" disabled={sendDisabled} onClick={onSend}>
        {mode === "edit" ? t("edit.submit") : mode === "entry" ? t("quick.send") : t("entry.submit")}
      </button>
    </div>
  );
}

export function KeyHints({ send }: { readonly send: string }) {
  const modifier = navigator.userAgent.includes("Mac") ? "⌘" : "Ctrl";

  return (
    <div class="qe-keys">
      <span>
        <kbd>⇥</kbd> {t("quick.keys.next")}
      </span>
      <span>
        <kbd>↑</kbd>
        <kbd>↓</kbd> {t("quick.keys.choose")}
      </span>
      <span>
        <kbd>↵</kbd> {t("quick.keys.pick")}
      </span>
      <span>
        <kbd>{modifier}</kbd>
        <kbd>↵</kbd> {send}
      </span>
    </div>
  );
}

interface ChangesProps {
  readonly groups: readonly ChangeGroup[];
  readonly onPutBack: (group: Group) => void;
}

/** The list the "{n} changes" button opens (QD13): each changed group in words, with Put back. */
export function ChangesList({ groups, onPutBack }: ChangesProps) {
  return (
    <ul class="qe-changes" id="qe-changes-list" aria-label={t("quick.changes.other", { count: String(groups.length) })}>
      {groups.map(({ group, lines }) => (
        <li key={group} data-group={group}>
          <span>{lines.join(" · ")}</span>
          <button
            type="button"
            class="text-button"
            data-put-back={group}
            onClick={() => {
              onPutBack(group);
            }}
          >
            {t("quick.putBack")}
          </button>
        </li>
      ))}
    </ul>
  );
}

interface DeleteProps {
  /** The transaction as the list shows it: payee or type, amount, date. */
  readonly title: string;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly onConfirm: () => void;
  readonly onBack: () => void;
}

/** "Delete this transaction?": nothing is deleted yet, the iPhone asks first (QD1, Delete view). */
export function DeleteView({ title, busy, failed, onConfirm, onBack }: DeleteProps) {
  return (
    <div class="qe-delete">
      <div class="qe-confirm">
        <h3 id="qe-delete-heading">
          <Icon name="trash" size={20} />
          {t("delete.heading")}
        </h3>
        <p class="qe-rowline" id="qe-delete-row">
          {title}
        </p>
        <p class="hint" id="qe-delete-text">
          {t("delete.text")}
        </p>
        <p class="qe-error" id="qe-error" role="alert">
          {failed ? t("entry.failed") : ""}
        </p>
      </div>
      <div class="qe-foot">
        <span class="qe-keys" />
        <button type="button" class="outline" id="qe-delete-back" onClick={onBack}>
          {t("delete.cancel")}
        </button>
        <button type="button" class="danger" id="qe-delete-confirm" disabled={busy} onClick={onConfirm}>
          {t("delete.confirm")}
        </button>
      </div>
    </div>
  );
}

interface BlockedProps {
  readonly message: string;
  readonly title: string;
  /** Offered when only the change is blocked (a too-large row, an older phone). */
  readonly onDelete: (() => void) | undefined;
  readonly onClose: () => void;
}

/** A row that cannot change here (QD14): the reason, the row in words, and Close. */
export function BlockedView({ message, title, onDelete, onClose }: BlockedProps) {
  return (
    <div class="qe-blocked">
      <div class="qe-main">
        <Banner kind="info" icon="phone" id="qe-blocked-message">
          {message}
        </Banner>
        <p class="qe-rowline" id="qe-blocked-row">
          {title}
        </p>
      </div>
      <div class="qe-foot">
        <span class="qe-keys" />
        {onDelete !== undefined && (
          <button type="button" class="outline" id="qe-delete" onClick={onDelete}>
            <Icon name="trash" size={15} />
            {t("edit.delete")}
          </button>
        )}
        <button type="button" class="outline" id="qe-blocked-close" onClick={onClose}>
          {t("quick.close")}
        </button>
      </div>
    </div>
  );
}
