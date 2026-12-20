// A listbox of options, laid out in columns. Filtering is the caller's: it passes only the options
// to show. The keyboard is handled by the caller's input, which calls `moveActive` and
// `onPick`; the list itself is operated by the pointer.
import { useEffect, useRef } from "preact/hooks";
import { Icon } from "../app/icons";
import { t } from "../i18n/i18n";

export interface Option {
  readonly id: string;
  readonly label: string;
  /** Small text at the end of the row, such as a currency or "Income". */
  readonly meta?: string | undefined;
  /** A category tint name: shows a dot with the class `tint-<name>`. */
  readonly tint?: string | null | undefined;
  /** A "Create ..." row. */
  readonly create?: boolean | undefined;
}

export interface OptionListProps {
  /** The id of the listbox; option `i` has the id `optionId(id, i)`. */
  readonly id?: string;
  readonly options: readonly Option[];
  /** The picked option id (single) or ids (multi). */
  readonly selected?: string | null | readonly string[] | ReadonlySet<string> | undefined;
  /** The highlighted index, or -1. */
  readonly active: number;
  readonly onPick: (option: Option, index: number) => void;
  readonly multi?: boolean;
  /** A fixed column count; by default the columns fill the width (11rem minimum). */
  readonly columns?: number;
  /** The listbox's accessible name. */
  readonly label?: string;
  /** Shown when there are no options. Default: `quick.options.nothing`. */
  readonly empty?: string;
}

export const defaultListId = "qe-options";

/** The DOM id of option `index`, for `aria-activedescendant`. */
export function optionId(listId: string, index: number): string {
  return `${listId}-${index}`;
}

/** The next active index after moving by `delta` (usually 1 or -1), wrapping at both ends. -1 when there are none. */
export function moveActive(active: number, delta: number, count: number): number {
  if (count <= 0) {
    return -1;
  }
  if (active < 0 || active >= count) {
    return delta >= 0 ? 0 : count - 1;
  }

  return (((active + delta) % count) + count) % count;
}

function isSelected(selected: OptionListProps["selected"], id: string): boolean {
  if (selected === undefined || selected === null) {
    return false;
  }
  if (typeof selected === "string") {
    return selected === id;
  }
  if (selected instanceof Set) {
    return selected.has(id);
  }

  return (selected as readonly string[]).includes(id);
}

export function OptionList({ id = defaultListId, options, selected, active, onPick, multi = false, columns, label, empty }: OptionListProps) {
  const activeRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [active, options]);

  return (
    <ul
      id={id}
      class="option-list"
      role="listbox"
      aria-label={label}
      aria-multiselectable={multi ? "true" : undefined}
      style={columns === undefined ? undefined : { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {options.length === 0 && (
        <li class="option-empty" role="presentation">
          {empty ?? t("quick.options.nothing")}
        </li>
      )}
      {options.map((option, index) => {
        const picked = isSelected(selected, option.id);
        const classes = ["option"];
        if (index === active) {
          classes.push("active");
        }
        if (picked) {
          classes.push("selected");
        }
        if (option.create === true) {
          classes.push("create");
        }

        return (
          <li
            key={option.id}
            id={optionId(id, index)}
            ref={index === active ? activeRef : null}
            class={classes.join(" ")}
            role="option"
            aria-selected={picked}
            data-option-id={option.id}
            // Keep focus in the caller's input while the pointer picks.
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              onPick(option, index);
            }}
          >
            {option.create === true && <Icon name="plus" size={16} />}
            {option.tint !== undefined && option.tint !== null && <span class={`dot tint-${option.tint}`} aria-hidden="true" />}
            <span class="option-label">{option.label}</span>
            {option.meta !== undefined && <span class="option-meta">{option.meta}</span>}
            {picked && (
              <span class="option-check">
                <Icon name="check" size={16} />
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
