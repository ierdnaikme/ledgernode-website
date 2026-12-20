// An anchored popover with a search input and an option list: used for the one-word answers (a
// category, a payee, a date) where a whole dialog would be too much. It closes on Escape, on a
// click outside and on a pick (not on a pick in multi mode). It is positioned with a style object
// (CSSOM), never a style attribute: the CSP forbids that.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../app/icons";
import { type Option, OptionList, type OptionListProps, moveActive, optionId } from "./OptionList";

export interface PickerPopoverProps {
  /** The element the popover hangs from. */
  readonly anchor: HTMLElement;
  readonly options: readonly Option[];
  readonly selected?: OptionListProps["selected"];
  readonly multi?: boolean;
  readonly onPick: (option: Option) => void;
  readonly onClose: () => void;
  /** The popover's accessible name, and the search input's. */
  readonly label: string;
  readonly id?: string;
  /**
   * A "Create ..." row: shown while something is typed that matches no option exactly. Picking it
   * calls `onCreate` with the typed name and closes.
   */
  readonly create?: { readonly label: (name: string) => string; readonly onCreate: (name: string) => void };
}

interface Place {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly maxHeight: number;
}

const gap = 4;
const margin = 8;
const wanted = 352; // 22rem
const minWidth = 240; // 15rem

/** Below the anchor, or above it when there is not room below and there is more above. Pure. */
export function placePopover(anchor: DOMRect, viewport: { width: number; height: number }, height: number): Place {
  const width = Math.min(Math.max(anchor.width, minWidth), viewport.width - 2 * margin);
  const left = Math.max(margin, Math.min(anchor.left, viewport.width - margin - width));
  const below = viewport.height - anchor.bottom - gap - margin;
  const above = anchor.top - gap - margin;
  const needed = Math.min(height > 0 ? height : wanted, wanted);
  if (below >= needed || below >= above) {
    return { top: anchor.bottom + gap, left, width, maxHeight: Math.min(wanted, Math.max(below, 0)) };
  }
  const maxHeight = Math.min(wanted, Math.max(above, 0));
  const shown = Math.min(needed, maxHeight);

  return { top: anchor.top - gap - shown, left, width, maxHeight };
}

const createId = "__create";

export function PickerPopover({ anchor, options, selected, multi = false, onPick, onClose, label, id = "picker-options", create }: PickerPopoverProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<Place>(() => placePopover(anchor.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }, 0));
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef({ onClose, anchor });
  latest.current = { onClose, anchor };

  const needle = query.trim().toLowerCase();
  const matching = needle === "" ? options : options.filter((option) => option.create === true || option.label.toLowerCase().includes(needle));
  const typed = query.trim();
  const shown =
    create !== undefined && typed !== "" && !options.some((option) => option.label.toLowerCase() === needle)
      ? [...matching, { id: createId, label: create.label(typed), create: true }]
      : matching;

  // Measure after the first paint of this content, so a popover that flips above sits against the anchor.
  useLayoutEffect(() => {
    setPlace(placePopover(anchor.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }, root.current?.offsetHeight ?? 0));
  }, [anchor, shown.length]);

  useLayoutEffect(() => {
    const close = (): void => {
      latest.current.onClose();
    };
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null;
      if (target !== null && !root.current?.contains(target) && !latest.current.anchor.contains(target)) {
        close();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    input.current?.focus();

    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      if (document.activeElement === document.body || root.current?.contains(document.activeElement) === true) {
        latest.current.anchor.focus();
      }
    };
  }, []);

  const pick = (option: Option): void => {
    if (option.id === createId && create !== undefined) {
      create.onCreate(typed);
    } else {
      onPick(option);
    }
    if (!multi) {
      onClose();
    }
  };
  const current = Math.min(active, shown.length - 1);

  return (
    <div
      ref={root}
      id="picker"
      class="picker"
      role="dialog"
      aria-label={label}
      style={{ top: `${place.top}px`, left: `${place.left}px`, width: `${place.width}px`, maxHeight: `${place.maxHeight}px` }}
    >
      <div class="picker-search">
        <Icon name="search" size={16} />
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label={label}
          placeholder={label}
          aria-expanded="true"
          aria-controls={id}
          aria-activedescendant={current >= 0 ? optionId(id, current) : undefined}
          autocomplete="off"
          value={query}
          onInput={(event) => {
            setQuery(event.currentTarget.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setActive(moveActive(current, event.key === "ArrowDown" ? 1 : -1, shown.length));
            } else if (event.key === "Enter") {
              event.preventDefault();
              const option = shown[current];
              if (option !== undefined) {
                pick(option);
              }
            }
          }}
        />
      </div>
      <OptionList id={id} options={shown} selected={selected} active={current} multi={multi} label={label} onPick={pick} />
    </div>
  );
}
