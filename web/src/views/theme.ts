// Chart colours come from CSS custom properties (styles.css, light and dark), read at render time.
// The colour scheme follows the system unless the owner picks light or dark; that choice is the
// only thing kept in localStorage, and it holds no ledger data.
import { signal } from "@preact/signals";
import { useEffect, useMemo, useState } from "preact/hooks";

export type ThemeChoice = "system" | "light" | "dark";

const themeStorageKey = "lnweb.theme";

/** The owner's colour scheme choice. `<html data-theme>` carries it to the stylesheet. */
export const themeChoice = signal<ThemeChoice>("system");

function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "system") {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = choice;
  }
}

/** Applies the stored choice before the first render, so the page does not flash the other scheme. */
export function initTheme(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(themeStorageKey);
  } catch {
    // Storage can be unavailable (a private window, a policy): follow the system.
  }
  const choice: ThemeChoice = stored === "light" || stored === "dark" ? stored : "system";
  applyTheme(choice);
  themeChoice.value = choice;
}

export function chooseTheme(choice: ThemeChoice): void {
  applyTheme(choice);
  try {
    if (choice === "system") {
      localStorage.removeItem(themeStorageKey);
    } else {
      localStorage.setItem(themeStorageKey, choice);
    }
  } catch {
    // The choice still holds for this page.
  }
  themeChoice.value = choice;
}

export interface ChartTheme {
  /** Eight categorical colours. */
  readonly palette: readonly string[];
  readonly text: string;
  readonly muted: string;
  readonly grid: string;
  readonly surface: string;
  readonly positive: string;
  readonly negative: string;
  /** The accent, for a picked month's label, and its soft tint, for the band behind it. */
  readonly accent: string;
  readonly accentSoft: string;
}

export function readChartTheme(): ChartTheme {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string): string => {
    const value = style.getPropertyValue(name).trim();
    if (value === "") {
      throw new Error(`missing CSS custom property ${name}`);
    }

    return value;
  };

  return {
    palette: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => read(`--chart-${String(n)}`)),
    text: read("--chart-text"),
    muted: read("--chart-muted"),
    grid: read("--chart-grid"),
    surface: read("--surface"),
    positive: read("--chart-positive"),
    negative: read("--chart-negative"),
    accent: read("--acc-text"),
    accentSoft: read("--acc-soft"),
  };
}

/**
 * The current theme; a new object when the colour scheme changes (the system's, or the owner's
 * choice), so charts re-render.
 */
export function useChartTheme(): ChartTheme {
  const choice = themeChoice.value;
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);

  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const update = (): void => {
      setSystemDark(query.matches);
    };
    query.addEventListener("change", update);

    return () => {
      query.removeEventListener("change", update);
    };
  }, []);

  return useMemo(readChartTheme, [choice, systemDark]);
}

/**
 * A category's colour: its position among `orderedIDs` picks a palette entry (wrapping), so the same
 * category has the same colour in every view that passes the same ordering.
 */
export function categoryColour(categoryID: string, orderedIDs: readonly string[], theme: ChartTheme): string {
  const index = orderedIDs.indexOf(categoryID);
  const at = index < 0 ? theme.palette.length - 1 : index % theme.palette.length;

  return theme.palette[at] ?? theme.text;
}
