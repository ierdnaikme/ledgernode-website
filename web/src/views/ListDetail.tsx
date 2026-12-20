// One list beside its detail, for Payees, Products, Categories and Needs review.
// The list is a box with its own scroll; the detail sits beside it, sticky, so picking an item in a
// long list never sends the owner to the bottom of the page. When the list and detail have less than
// 50rem (an iPad in portrait) the list takes the full width and the detail opens in a side sheet.
//
// It holds no data of its own: the caller passes the rows, the picked id (from the route, trap T7),
// `onPick` and the detail. A picked item that a search hides stays picked: its detail stays shown.
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../app/icons";
import { t } from "../i18n/i18n";
import { Dialog } from "../ui/Dialog";

export interface ListRow {
  readonly id: string;
}

/** A heading over consecutive rows (Needs review groups its rows by reason). */
export interface ListGroup {
  /** Unique among the groups; part of the heading's element id. */
  readonly key: string;
  readonly label: ComponentChildren;
}

export interface ListDetailProps<R extends ListRow> {
  /** The base of the element ids: `<id>-list`, `<id>-detail`, `<id>-sheet`. */
  readonly id: string;
  /** The list's accessible name. */
  readonly label: string;
  readonly rows: readonly R[];
  /** The picked row's id, or null. */
  readonly picked: string | null;
  readonly onPick: (id: string) => void;
  /** A row's content; the row element itself (its role, selection and focus) is this component's. */
  readonly renderRow: (row: R, picked: boolean) => ComponentChildren;
  /** The picked item's detail. */
  readonly detail: ComponentChildren;
  /** The side sheet's accessible name. */
  readonly detailLabel: string;
  /** Shown beside the list when nothing is picked (wide layout only). */
  readonly placeholder?: ComponentChildren;
  /** Shown instead of the list when there are no rows. */
  readonly empty?: ComponentChildren;
  /** Groups consecutive rows under a heading: rows with the same `key` next to each other share one. */
  readonly groupOf?: ((row: R) => ListGroup) | undefined;
  /** Optional header rendered inside the top of the left list card (e.g. search, sort, filters, column labels). */
  readonly listHeader?: ComponentChildren;
  /** Optional footer rendered inside the bottom of the left list card (e.g. row count, keyboard hint, total). */
  readonly listFooter?: ComponentChildren;
  /**
   * Whether a narrow layout opens the side sheet on arrival. By default it does when an item is
   * picked; a caller that shows a default item the owner did not pick passes false.
   */
  readonly openSheet?: boolean | undefined;
}

/**
 * Below this width of the list and detail together (50rem), the detail opens in a side sheet. RD5 said
 * 60rem of card, but this box is the card's content: at 1280 px with the sidebar open it is about 58rem,
 * so 60rem would put a laptop in the iPad layout. At 820 px (iPad portrait) it is about 47rem.
 */
export const sheetBelowRem = 50;

/** The row `delta` steps from `current` (clamped at both ends), or the first row when none is current. */
export function stepRow(ids: readonly string[], current: string | null, delta: number): string | undefined {
  if (ids.length === 0) {
    return undefined;
  }
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) {
    return delta >= 0 ? ids[0] : ids[ids.length - 1];
  }

  return ids[Math.max(0, Math.min(ids.length - 1, at + delta))];
}

function remPixels(): number {
  const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);

  return Number.isFinite(size) && size > 0 ? size : 16;
}

/** Splits rows into runs of the same group, in order. */
export function groupRuns<R>(rows: readonly R[], groupOf: (row: R) => ListGroup): { readonly group: ListGroup; readonly rows: readonly R[] }[] {
  const runs: { group: ListGroup; rows: R[] }[] = [];
  for (const row of rows) {
    const group = groupOf(row);
    const last = runs[runs.length - 1];
    if (last !== undefined && last.group.key === group.key) {
      last.rows.push(row);
    } else {
      runs.push({ group, rows: [row] });
    }
  }

  return runs;
}

export function ListDetail<R extends ListRow>({
  id,
  label,
  rows,
  picked,
  onPick,
  renderRow,
  detail,
  detailLabel,
  placeholder,
  empty,
  groupOf,
  listHeader,
  listFooter,
  openSheet,
}: ListDetailProps<R>) {
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const detailBox = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [sheet, setSheet] = useState(openSheet ?? picked !== null);
  /** Set by the keyboard: once the new pick renders, its row takes the focus. */
  const focusPicked = useRef(false);

  useLayoutEffect(() => {
    const element = root.current;
    if (element === null) {
      return undefined;
    }
    const measure = (): void => {
      setNarrow(element.getBoundingClientRect().width < sheetBelowRem * remPixels());
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);

    return () => {
      observer.disconnect();
    };
  }, []);

  const rowElement = (rowId: string | null): HTMLElement | null =>
    rowId === null ? null : (list.current?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(rowId)}"]`) ?? null);

  useLayoutEffect(() => {
    const row = rowElement(picked);
    if (row === null) {
      return;
    }
    // Keep the picked row in view inside the list's own scroll box, never by scrolling the page.
    const box = list.current;
    if (box !== null) {
      const top = row.offsetTop - box.offsetTop;
      if (top < box.scrollTop) {
        box.scrollTop = top;
      } else if (top + row.offsetHeight > box.scrollTop + box.clientHeight) {
        box.scrollTop = top + row.offsetHeight - box.clientHeight;
      }
    }
    if (focusPicked.current) {
      focusPicked.current = false;
      row.focus({ preventScroll: true });
    }
  }, [picked]);

  const ids = rows.map((row) => row.id);
  const pick = (rowId: string, open: boolean): void => {
    // Called for the picked row too: a caller that shows a default row learns that the owner chose it.
    onPick(rowId);
    if (open) {
      setSheet(true);
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (target.closest("input, select, textarea, button") !== null || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    let delta = 0;
    switch (event.key) {
      case "ArrowDown":
      case "j":
      case "J":
        delta = 1;
        break;
      case "ArrowUp":
      case "k":
      case "K":
        delta = -1;
        break;
      case "Home":
        delta = -ids.length;
        break;
      case "End":
        delta = ids.length;
        break;
      case "Enter": {
        event.preventDefault();
        const rowId = target.closest<HTMLElement>("[data-row-id]")?.dataset.rowId;
        if (rowId === undefined) {
          return;
        }
        pick(rowId, true);
        if (!narrow) {
          // Into the detail: its first control, or the detail itself.
          const box = detailBox.current;
          (box?.querySelector<HTMLElement>("button, [href], input, select, textarea, [tabindex='0']") ?? box)?.focus();
        }

        return;
      }
      default:
        return;
    }
    event.preventDefault();
    const next = stepRow(ids, picked, delta);
    if (next === undefined) {
      return;
    }
    if (next === picked) {
      rowElement(next)?.focus({ preventScroll: true });

      return;
    }
    focusPicked.current = true;
    onPick(next);
  };

  const tabbable = picked !== null && ids.includes(picked) ? picked : (ids[0] ?? null);
  const showSheet = narrow && sheet && picked !== null;
  const option = (row: R) => {
    const isPicked = row.id === picked;

    return (
      <li
        key={row.id}
        class="ld-row"
        role="option"
        aria-selected={isPicked}
        tabIndex={row.id === tabbable ? 0 : -1}
        data-row-id={row.id}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("input, button, a") !== null) {
            return;
          }
          pick(row.id, true);
        }}
      >
        {renderRow(row, isPicked)}
      </li>
    );
  };

  const hasHeader = listHeader !== undefined && listHeader !== false && listHeader !== null;
  const hasFooter = listFooter !== undefined && listFooter !== false && listFooter !== null;

  return (
    <div ref={root} class={narrow ? "list-detail narrow" : "list-detail"}>
      <div class="ld-list-card">
        {hasHeader && <div class="ld-list-head">{listHeader}</div>}
        {rows.length === 0 && empty !== undefined ? (
          <div class="ld-empty">{empty}</div>
        ) : (
          <ul ref={list} id={`${id}-list`} class="ld-list" role="listbox" aria-label={label} onKeyDown={onKeyDown}>
            {groupOf === undefined
              ? rows.map(option)
              : groupRuns(rows, groupOf).map((run) => (
                  <li key={run.group.key} class="ld-group" role="group" aria-labelledby={`${id}-group-${run.group.key}`}>
                    <div id={`${id}-group-${run.group.key}`} class="ld-group-head">
                      {run.group.label}
                    </div>
                    <ul class="ld-group-rows" role="none">
                      {run.rows.map(option)}
                    </ul>
                  </li>
                ))}
          </ul>
        )}
        {hasFooter && <div class="ld-list-foot">{listFooter}</div>}
      </div>
      {!narrow && (
        <div ref={detailBox} id={`${id}-detail`} class="ld-detail ld-detail-card" tabIndex={-1}>
          {picked === null ? placeholder : detail}
        </div>
      )}
      {showSheet && (
        <Dialog
          id={`${id}-sheet`}
          class="ld-sheet"
          aria-label={detailLabel}
          returnTo={rowElement(picked)}
          onClose={() => {
            setSheet(false);
          }}
        >
          <div class="ld-sheet-head">
            <button
              type="button"
              class="icon-button"
              aria-label={t("listDetail.close")}
              title={t("listDetail.close")}
              onClick={() => {
                setSheet(false);
              }}
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          <div id={`${id}-detail`} class="ld-sheet-body">
            {detail}
          </div>
        </Dialog>
      )}
    </div>
  );
}
