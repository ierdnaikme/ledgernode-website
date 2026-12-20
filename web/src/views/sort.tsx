// Sortable table headers: a hook that holds the sort, and the header cell that changes it.
import { useState } from "preact/hooks";

export type Direction = "ascending" | "descending";

export interface SortState<K extends string> {
  readonly key: K;
  readonly direction: Direction;
}

export interface Sort<K extends string> {
  readonly state: SortState<K>;
  /** Sorts by `key`; on the column already in use it flips the direction. */
  readonly choose: (key: K) => void;
}

/**
 * The sort of one table. It is back to `initial` whenever `scope` changes (a new period, say) and
 * stays put otherwise. `firstDirection` is the direction a column gets when it is first chosen.
 */
export function useSort<K extends string>(
  initial: SortState<K>,
  scope: string,
  firstDirection: (key: K) => Direction,
): Sort<K> {
  const [chosen, setChosen] = useState<{ readonly scope: string; readonly state: SortState<K> } | null>(null);
  if (chosen !== null && chosen.scope !== scope) {
    // Cleared in this render, so returning to an earlier scope cannot restore the old sort.
    setChosen(null);
  }
  const state = chosen?.scope === scope ? chosen.state : initial;

  return {
    state,
    choose: (key) => {
      const direction =
        key === state.key ? (state.direction === "ascending" ? "descending" : "ascending") : firstDirection(key);
      setChosen({ scope, state: { key, direction } });
    },
  };
}

/** A column header cell whose button sorts the table by `column`. `label` is the visible text. */
export function SortHeader<K extends string>(props: {
  readonly column: K;
  readonly label: string;
  /** The button's accessible name, for example "Sort by amount". */
  readonly action: string;
  readonly sort: Sort<K>;
  readonly class?: string;
}) {
  const { column, label, action, sort } = props;
  const active = sort.state.key === column;

  return (
    <th scope="col" class={props.class} aria-sort={active ? sort.state.direction : "none"}>
      <button type="button" class="sort-button" aria-label={action} onClick={() => { sort.choose(column); }}>
        <span>{label}</span>
        <span class="sort-indicator" aria-hidden="true">
          {active ? (sort.state.direction === "ascending" ? "▲" : "▼") : ""}
        </span>
      </button>
    </th>
  );
}
