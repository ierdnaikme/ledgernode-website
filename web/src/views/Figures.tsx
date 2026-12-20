// Shared figure parts of the redesign (plan R6 & P0): figure tiles (inset or standalone cards),
// the one-line share bar, the change chip, and the initials avatar. Widths and colours are Preact
// style objects (the CSP allows no style attribute).
import type { ComponentChildren } from "preact";
import { language } from "../i18n/current";
import { formatMoney, formatPercent } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { Hue } from "../app/chrome";
import { Icon, type IconName } from "../app/icons";

/** A signed amount: "+€12.00", "−€3.50", "€0.00". */
export function signedMoney(amount: bigint, currency: string): string {
  if (amount > 0n) {
    return `+${formatMoney(amount, currency, language)}`;
  }
  if (amount < 0n) {
    return `−${formatMoney(-amount, currency, language)}`;
  }

  return formatMoney(0n, currency, language);
}

export type FigureHue = Hue | "ok" | "warn" | "neg";

export interface Figure {
  /** The value element's id, for tests and links. */
  readonly id?: string;
  readonly label: ComponentChildren;
  readonly value: ComponentChildren;
  /** Small text under the value. */
  readonly note?: ComponentChildren;
  /** Subtle tinted tile background and border (e.g. green Left over, rose Spent). */
  readonly hue?: FigureHue | undefined;
  /** Optional icon inside a small circular tinted badge beside the label. */
  readonly icon?: IconName | undefined;
  /** Hue for the icon badge (falls back to `hue` or violet). */
  readonly iconHue?: Hue | undefined;
  /** Extra CSS class on the value element (e.g. "pos" or "neg"). */
  readonly valueClass?: string | undefined;
  /** Extra CSS class on the note element (e.g. "pos", "warn", or "neg"). */
  readonly noteClass?: string | undefined;
  /** Extra content below the note (sparkline or progress bar). */
  readonly extra?: ComponentChildren | undefined;
  /** Optional link destination on a standalone tile (e.g. Net worth → #/accounts). */
  readonly href?: string | undefined;
  /** Optional plain-click handler when `href` is set, to navigate via `openRoute`. */
  readonly onNavigate?: (() => void) | undefined;
}

/** Up to four figures in tiles; they wrap to two by two below 700px. */
export function FigureTiles({
  figures,
  id,
  standalone = false,
}: {
  readonly figures: readonly Figure[];
  readonly id?: string;
  /** When true, each tile renders as its own white card (Dashboard top row). */
  readonly standalone?: boolean;
}) {
  return (
    <dl class={standalone ? "figure-tiles standalone" : "figure-tiles"} id={id}>
      {figures.map((figure, index) => {
        const classes = ["figure-tile"];
        if (standalone) {
          classes.push("standalone");
        }
        if (figure.hue !== undefined) {
          classes.push("tinted", `hue-${figure.hue}`);
        }
        if (figure.href !== undefined) {
          classes.push("linked");
        }
        const iconHue = figure.iconHue ?? (figure.hue === "ok" ? "green" : figure.hue === "warn" ? "amber" : figure.hue === "neg" ? "rose" : (figure.hue ?? "violet"));
        const valueClass = figure.valueClass === undefined ? undefined : `figure-value ${figure.valueClass}`;
        const noteClass = figure.noteClass === undefined ? "figure-note" : `figure-note ${figure.noteClass}`;

        return (
          <div class={classes.join(" ")} key={figure.id ?? index}>
            <dt class={figure.icon === undefined ? undefined : "figure-label-icon"}>
              {figure.icon !== undefined && (
                <span class={`figure-icon hue-${iconHue}`}>
                  <Icon name={figure.icon} size={15} />
                </span>
              )}
              {figure.href === undefined ? (
                figure.label
              ) : (
                <a
                  class="figure-tile-link"
                  href={figure.href}
                  onClick={
                    figure.onNavigate === undefined
                      ? undefined
                      : (event) => {
                          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                            return;
                          }
                          event.preventDefault();
                          figure.onNavigate?.();
                        }
                  }
                >
                  {figure.label}
                </a>
              )}
            </dt>
            <dd id={figure.id} class={valueClass}>
              {figure.value}
            </dd>
            {figure.note !== undefined && <dd class={noteClass}>{figure.note}</dd>}
            {figure.extra !== undefined && <dd class="figure-extra">{figure.extra}</dd>}
          </div>
        );
      })}
    </dl>
  );
}

const avatarHues: readonly Hue[] = ["amber", "green", "blue", "teal", "rose", "violet", "indigo"];

/** Picks a deterministic view hue for a payee or label name so its avatar stays consistent everywhere. */
export function avatarHue(name: string): Hue {
  const trimmed = name.trim();
  if (trimmed === "") {
    return "slate";
  }
  const code = (trimmed.codePointAt(0) ?? 0) + trimmed.length;

  return avatarHues[code % avatarHues.length] ?? "amber";
}

/** A small circular tinted badge holding the first character of a name (Dashboard Top payees, Payees). */
export function Avatar({ name, hue, size = "sm" }: { readonly name: string; readonly hue?: Hue; readonly size?: "sm" | "lg" }) {
  const initial = (Array.from(name.trim())[0] ?? "?").toLocaleUpperCase(language);
  const picked = hue ?? avatarHue(name);

  return (
    <span class={`avatar hue-${picked}${size === "lg" ? " lg" : ""}`} aria-hidden="true">
      {initial}
    </span>
  );
}

export interface Share {
  readonly id: string;
  readonly label: string;
  /** Minor units; a part's width is its share of the sum of all parts. Zero and negative parts are not drawn. */
  readonly value: bigint;
  /** A CSS colour, from `categoryColour` or a chart token. */
  readonly colour?: string;
  /** Or a view hue (`hue-<name>` in styles.css), when the parts are account types or views. */
  readonly hue?: Hue;
}

function partStyle(part: Share): { background: string } | undefined {
  return part.colour === undefined ? undefined : { background: part.colour };
}

/** Each part's share of the positive total, as a fraction. */
export function shareFractions(parts: readonly Share[]): readonly number[] {
  const total = parts.reduce((sum, part) => (part.value > 0n ? sum + part.value : sum), 0n);
  if (total === 0n) {
    return parts.map(() => 0);
  }

  // Ten thousandths, in BigInt, so a large total keeps its precision.
  return parts.map((part) => (part.value > 0n ? Number((part.value * 10_000n) / total) / 10_000 : 0));
}

/** A one-line bar of parts, with a legend naming each part and its share. */
export function ShareBar({ parts, label, id }: { readonly parts: readonly Share[]; readonly label: string; readonly id?: string }) {
  const fractions = shareFractions(parts);

  return (
    <div class="share" id={id}>
      <div class="share-bar" role="img" aria-label={label}>
        {parts.map((part, index) =>
          (fractions[index] ?? 0) > 0 ? <span
              key={part.id}
              class={part.hue === undefined ? "share-part" : `share-part hue-${part.hue}`}
              style={{ width: `${String((fractions[index] ?? 0) * 100)}%`, ...partStyle(part) }}
            /> : null,
        )}
      </div>
      <ul class="share-legend">
        {parts.map((part, index) => (
          <li key={part.id}>
            <span class={part.hue === undefined ? "share-dot" : `share-dot hue-${part.hue}`} style={partStyle(part)} aria-hidden="true" />
            <span class="share-name">{part.label}</span>
            <span class="share-percent">{formatPercent(fractions[index] ?? 0, language)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export type ChangeKind = "up" | "down" | "usual" | "new";

export interface Change {
  readonly kind: ChangeKind;
  /** current / previous − 1; null for "new". */
  readonly fraction: number | null;
}

/**
 * How `current` compares with `previous`: "new" without history (previous null or zero while current
 * is not), "usual" within ±5% (inclusive), else up or down. Compared in BigInt.
 */
export function changeOf(current: bigint, previous: bigint | null): Change {
  if (previous === null || previous === 0n) {
    return current === 0n ? { kind: "usual", fraction: 0 } : { kind: "new", fraction: null };
  }
  const difference = current - previous;
  const magnitude = previous < 0n ? -previous : previous;
  const absolute = difference < 0n ? -difference : difference;
  const fraction = Number((difference * 10_000n) / magnitude) / 10_000;
  if (absolute * 100n <= magnitude * 5n) {
    return { kind: "usual", fraction };
  }

  return { kind: difference > 0n ? "up" : "down", fraction };
}

/** The chip's text: "▲ 31%", "▼ 9%", "as usual" or "new". */
export function changeText(change: Change): string {
  switch (change.kind) {
    case "new":
      return t("figures.new");
    case "usual":
      return t("figures.usual");
    case "up":
      return t("figures.up", { percent: formatPercent(change.fraction ?? 0, language) });
    case "down":
      return t("figures.down", { percent: formatPercent(Math.abs(change.fraction ?? 0), language) });
  }
}

/**
 * A spending change: up is amber (attention), down is green, "as usual" and "new" are neutral.
 * `title` says what it is compared with, for the hover and for readers.
 */
export function ChangeChip({ current, previous, title, id }: { readonly current: bigint; readonly previous: bigint | null; readonly title?: string; readonly id?: string }) {
  const change = changeOf(current, previous);

  return (
    <span class={`change-chip ${change.kind}`} id={id} title={title}>
      {changeText(change)}
    </span>
  );
}
