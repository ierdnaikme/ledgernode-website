// The bar that floats at the bottom while rows are selected,
// on the Transactions and Needs Review tabs: the count, "Select all {N} matching", the actions, a
// clear button, and after a bulk send the rows that were not sent with a short reason. The selection
// itself is the view's state, kept by `useSelection`: ticking, Shift-click ranges, and the rows a
// bulk send left selected. A view opens the palette's bulk mode (quick/BulkMode.tsx) on an action.
import { useRef, useState } from "preact/hooks";
import { Icon, type IconName } from "../app/icons";
import { language } from "../i18n/current";
import { formatCount } from "../i18n/format";
import { type MessageKey, t } from "../i18n/i18n";
import { deleteKind, updateKind } from "../edit/kinds";
import { type BulkAction, bulkActions, maxSelection } from "./bulkEligibility";

const actionKeys = {
  editCategory: "bulk.action.editCategory",
  editPayee: "bulk.action.editPayee",
  editDate: "bulk.action.editDate",
  editNotes: "bulk.action.editNotes",
  addTag: "bulk.action.addTag",
  removeTag: "bulk.action.removeTag",
  delete: "bulk.action.delete",
} as const satisfies Record<BulkAction, MessageKey>;

/** The label of a bulk action, for the bar and the palette's tabs. */
export const actionLabel = (action: BulkAction): string => t(actionKeys[action]);

export const actionIcons = {
  editCategory: "treemap",
  editPayee: "store",
  editDate: "calendar",
  editNotes: "note",
  addTag: "tag",
  removeTag: "tag",
  delete: "trash",
} as const satisfies Record<BulkAction, IconName>;

/** The actions the phone takes: the update kind for every change, the delete kind for deletions. */
export function actionsFor(kinds: readonly string[]): readonly BulkAction[] {
  return bulkActions.filter((action) => kinds.includes(action === "delete" ? deleteKind : updateKind));
}

const whyKeys: Readonly<Partial<Record<MessageKey, MessageKey>>> = {
  "bulk.blocker.requiresUnsplitTransactions": "selection.why.split",
  "bulk.blocker.requiresSimpleTransactions": "selection.why.notSimple",
  "bulk.blocker.requiresCompatibleCategoryKind": "selection.why.kind",
  "bulk.skip.noChange": "selection.why.same",
  "bulk.skip.waiting": "selection.why.waiting",
  "edit.blocked.type": "selection.why.phoneOnly",
  "edit.blocked.archived": "selection.why.archived",
  "edit.error.tooLarge": "selection.why.tooLarge",
};

/** A skip reason in one or two words, for the bar; reasons without a short word keep their message. */
export function shortWhy(reason: MessageKey, action: BulkAction): string {
  if (action === "removeTag" && reason === "bulk.skip.noChange") {
    return t("selection.why.noTag");
  }
  const short = whyKeys[reason];

  return t(short ?? reason);
}

/** A row a bulk send did not send: its name and why. */
export interface NotSent {
  readonly id: string;
  readonly name: string;
  readonly why: string;
}

/** The ids between `anchor` and `id` in `order`, both included; just `id` when either is not there. */
export function rangeBetween(order: readonly string[], anchor: string | null, id: string): readonly string[] {
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const to = order.indexOf(id);
  if (from < 0 || to < 0) {
    return [id];
  }

  return order.slice(Math.min(from, to), Math.max(from, to) + 1);
}

export interface Selection {
  /** The selected transaction IDs, in the order they were selected. */
  readonly selected: readonly string[];
  /** The rows the last bulk send left out, while they are the selection. */
  readonly notSent: readonly NotSent[];
  /**
   * Ticks or unticks `id`. With `range` (the Shift key) and a last ticked row, selects every row of
   * `range` from that row to `id` instead.
   */
  readonly toggle: (id: string, range?: readonly string[]) => void;
  readonly set: (ids: readonly string[]) => void;
  readonly clear: () => void;
  /** After a bulk send: only the rows not sent stay selected, and the bar names them. */
  readonly finish: (notSent: readonly NotSent[]) => void;
}

/** The selection of a view, capped at the inbox's cap (E12). */
export function useSelection(): Selection {
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [notSent, setNotSent] = useState<readonly NotSent[]>([]);
  const anchor = useRef<string | null>(null);

  const change = (next: (old: readonly string[]) => readonly string[]): void => {
    setNotSent([]);
    setSelected((old) => next(old).slice(0, maxSelection));
  };

  return {
    selected,
    notSent,
    toggle: (id, range) => {
      const last = anchor.current;
      anchor.current = id;
      if (range !== undefined && last !== null) {
        const ids = rangeBetween(range, last, id);
        change((old) => [...old, ...ids.filter((x) => !old.includes(x))]);
      } else {
        change((old) => (old.includes(id) ? old.filter((x) => x !== id) : old.length >= maxSelection ? old : [...old, id]));
      }
    },
    set: (ids) => {
      anchor.current = null;
      change(() => ids);
    },
    clear: () => {
      anchor.current = null;
      change(() => []);
    },
    finish: (rows) => {
      anchor.current = null;
      setSelected(rows.map((row) => row.id));
      setNotSent(rows);
    },
  };
}

interface Props {
  readonly count: number;
  /** How many rows match the view; "Select all" shows while fewer (up to the cap) are selected. */
  readonly matching: number;
  readonly actions: readonly BulkAction[];
  readonly notSent: readonly NotSent[];
  readonly onAction: (action: BulkAction) => void;
  readonly onSelectAll: () => void;
  readonly onClear: () => void;
}

export function SelectionBar({ count, matching, actions, notSent, onAction, onSelectAll, onClear }: Props) {
  if (count === 0) {
    return null;
  }
  const all = Math.min(matching, maxSelection);

  return (
    <div class="selection-bar" id="selection-bar" role="toolbar" aria-label={t("selection.label")}>
      <span class="sb-count" id="selection-count">
        {t("bulk.selected", { count: formatCount(count, language) })}
      </span>
      {count < all && (
        <button type="button" class="text-button" id="selection-all" onClick={onSelectAll}>
          {t("bulk.selectAll", { count: formatCount(all, language) })}
        </button>
      )}
      <span class="sb-sep" aria-hidden="true" />
      <div class="sb-actions">
        {actions.map((action) => (
          <button
            key={action}
            type="button"
            class={`sb-action${action === "delete" ? " neg" : ""}`}
            data-bulk={action}
            title={actionLabel(action)}
            aria-label={actionLabel(action)}
            onClick={() => {
              onAction(action);
            }}
          >
            <Icon name={actionIcons[action]} size={15} />
            <span>{actionLabel(action)}</span>
          </button>
        ))}
      </div>
      <span class="sb-sep" aria-hidden="true" />
      <button type="button" class="icon-button" id="selection-clear" aria-label={t("bulk.clear")} title={t("bulk.clear")} onClick={onClear}>
        <Icon name="x" size={16} />
      </button>
      {notSent.length > 0 && (
        <div class="sb-result" id="selection-result" role="status">
          <Icon name="info" size={13} />
          <span>
            {t("selection.notSent", { list: "" })}
            {notSent.map((row, index) => (
              <span key={row.id} data-id={row.id}>
                {index > 0 && " · "}
                <b>{row.name}</b> ({row.why})
              </span>
            ))}
          </span>
        </div>
      )}
    </div>
  );
}
