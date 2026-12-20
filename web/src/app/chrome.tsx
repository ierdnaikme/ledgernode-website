// The page frame shared by every screen: the brand, the colour scheme switch, the unlocked shell
// (a sidebar on wide screens, a top bar on an iPad in portrait) and the single-card pages.
import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n/i18n";
import { chooseTheme, type ThemeChoice, themeChoice } from "../views/theme";
import { Icon, type IconName } from "./icons";
import { registerShortcut } from "./shortcuts";
import { ToastRegion } from "./Toast";

const sidebarStorageKey = "lnweb.sidebar";

/**
 * True when the sidebar is folded to the icon rail (RD3). Like the theme choice, it is kept in
 * localStorage (`"rail"`, or absent) and holds no ledger data. The rail exists only at 56rem and wider.
 */
export const sidebarRail = signal(false);

/** Reads the stored choice before the first render. */
export function initSidebar(): void {
  try {
    sidebarRail.value = localStorage.getItem(sidebarStorageKey) === "rail";
  } catch {
    // Storage can be unavailable (a private window, a policy): start open.
  }
}

/** Folds the sidebar to the rail, or opens it again. */
export function toggleSidebar(): void {
  const rail = !sidebarRail.value;
  try {
    if (rail) {
      localStorage.setItem(sidebarStorageKey, "rail");
    } else {
      localStorage.removeItem(sidebarStorageKey);
    }
  } catch {
    // The choice still holds for this page.
  }
  sidebarRail.value = rail;
}

/** The colour a view or a status is tinted with; styles.css maps each to an oklch hue. */
export type Hue = "blue" | "rose" | "green" | "amber" | "teal" | "violet" | "indigo" | "slate";

/** The violet mark and the name, as at the top of the sidebar and of every single-card page. */
export function Brand({ compact = false }: { readonly compact?: boolean }) {
  return (
    <div class={compact ? "brand compact" : "brand"}>
      <span class="brand-mark">
        <Icon name="mark" size={compact ? 16 : 20} />
      </span>
      <span class="brand-text">
        <span class="brand-name">{t("app.brand")}</span>
        {compact ? null : <span class="brand-sub">{t("app.subtitle")}</span>}
      </span>
    </div>
  );
}

const themeOptions: readonly { readonly choice: ThemeChoice; readonly icon: IconName; readonly label: "theme.system" | "theme.light" | "theme.dark" }[] = [
  { choice: "system", icon: "monitor", label: "theme.system" },
  { choice: "light", icon: "sun", label: "theme.light" },
  { choice: "dark", icon: "moon", label: "theme.dark" },
];

/** System, light or dark: three pressed-state buttons, each named for assistive technology. */
export function ThemeSwitch() {
  const current = themeChoice.value;

  return (
    <div class="theme-switch" role="group" aria-label={t("theme.label")}>
      {themeOptions.map((option) => (
        <button
          key={option.choice}
          type="button"
          class="theme-option"
          aria-pressed={current === option.choice}
          aria-label={t(option.label)}
          title={t(option.label)}
          data-theme-choice={option.choice}
          onClick={() => {
            chooseTheme(option.choice);
          }}
        >
          <Icon name={option.icon} size={16} />
        </button>
      ))}
    </div>
  );
}

/**
 * The scheme switch in the rail: one button that opens the same three choices in a small popover
 * beside it. The popover is fixed-positioned with a style object (the sidebar scrolls, and would clip
 * an absolute one); Escape, a click outside or a choice closes it.
 */
function ThemeMenu() {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ left: number; bottom: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const current = themeOptions.find((option) => option.choice === themeChoice.value) ?? themeOptions[0]!;

  useLayoutEffect(() => {
    if (!open || button.current === null) {
      return;
    }
    const box = button.current.getBoundingClientRect();
    setPlace({ left: box.right + 8, bottom: window.innerHeight - box.bottom });
    pop.current?.querySelector<HTMLElement>("[aria-pressed=true]")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (pop.current?.contains(target) !== true && button.current?.contains(target) !== true) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);

    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div class="theme-menu">
      <button
        ref={button}
        type="button"
        id="theme-menu"
        class="icon-button"
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={t("theme.label")}
        title={t("theme.label")}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Icon name={current.icon} size={18} />
      </button>
      {open && (
        <div
          ref={pop}
          class="theme-menu-pop"
          style={place === null ? { visibility: "hidden" } : { left: `${String(place.left)}px`, bottom: `${String(place.bottom)}px` }}
          onClick={(event) => {
            if ((event.target as HTMLElement).closest("button") !== null) {
              setOpen(false);
              button.current?.focus();
            }
          }}
        >
          <ThemeSwitch />
        </div>
      )}
    </div>
  );
}

/**
 * The unlocked frame: brand and the fold button, the view tabs (when there is data), the scheme
 * switch and the Lock button in the sidebar; the content beside it. The sidebar folds to an icon rail
 * with the button or `[` (RD3). Below 56rem the sidebar becomes a top bar and there is no rail.
 */
export function AppShell({
  nav,
  search,
  onLock,
  children,
}: {
  readonly nav?: ComponentChildren;
  /** The Jump to control, under the brand. */
  readonly search?: ComponentChildren;
  readonly onLock: () => void;
  readonly children: ComponentChildren;
}) {
  const rail = sidebarRail.value;
  useEffect(() => registerShortcut("[", toggleSidebar), []);
  const foldLabel = rail ? t("nav.showSidebar") : t("nav.hideSidebar");

  return (
    <div class={rail ? "shell rail" : "shell"}>
      <header class="sidebar">
        <div class="sidebar-top">
          <Brand />
          <button
            type="button"
            id="sidebar-fold"
            class="icon-button sidebar-fold"
            aria-expanded={!rail}
            aria-label={foldLabel}
            title={foldLabel}
            onClick={toggleSidebar}
          >
            <Icon name="sidebar" size={18} />
          </button>
        </div>
        {search}
        {nav}
        <div class="sidebar-foot">
          <ThemeSwitch />
          <ThemeMenu />
          <button type="button" id="lock-now" class="outline lock-button" aria-label={t("app.lock")} title={rail ? t("app.lock") : undefined} onClick={onLock}>
            <Icon name="lock" size={18} />
            <span>{t("app.lock")}</span>
          </button>
        </div>
      </header>
      {children}
      <ToastRegion />
    </div>
  );
}

interface SoloProps {
  /** The `<main>` element's id, which the browser tests look for. */
  readonly id: string;
  readonly icon?: IconName;
  readonly hue?: Hue | "neg" | "warn" | "ok";
  /** Spins the icon: something is in progress. */
  readonly busy?: boolean;
  /** Wider, left-aligned card for the QR code screens; the others are centred. */
  readonly wide?: boolean;
  readonly children: ComponentChildren;
}

/** A single card in the middle of the page: lock, setup, pairing and every status screen. */
export function SoloPage({ id, icon, hue = "violet", busy = false, wide = false, children }: SoloProps) {
  return (
    <main id={id} class="solo">
      <div class={wide ? "card solo-card wide" : "card solo-card status-card"}>
        <Brand compact />
        {icon === undefined ? null : (
          <div class={`status-mark hue-${hue}${busy ? " busy" : ""}`}>
            <Icon name={icon} size={28} />
          </div>
        )}
        {children}
      </div>
      <div class="solo-foot">
        <ThemeSwitch />
      </div>
    </main>
  );
}

/** A view card's title row: a tinted icon tile, the heading, optional subtitle, and right-aligned actions. */
export function ViewHead({
  id,
  icon,
  hue,
  subtitle,
  actions,
  children,
}: {
  readonly id: string;
  readonly icon: IconName;
  readonly hue: Hue;
  /** Quiet line under the heading text (used by Data and optional on other views). */
  readonly subtitle?: ComponentChildren;
  /** Buttons or controls at the end of the row, such as PeriodPicker, RangeSwitch or Add. */
  readonly actions?: ComponentChildren;
  readonly children: ComponentChildren;
}) {
  const hasSubtitle = subtitle !== undefined && subtitle !== false && subtitle !== null;

  return (
    <div class="card-head">
      <span class={`tile hue-${hue}`}>
        <Icon name={icon} size={20} />
      </span>
      {hasSubtitle ? (
        <div class="card-head-text">
          <h2 id={id}>{children}</h2>
          <p class="card-head-sub">{subtitle}</p>
        </div>
      ) : (
        <h2 id={id}>{children}</h2>
      )}
      {actions === undefined || actions === false ? null : <div class="card-head-actions">{actions}</div>}
    </div>
  );
}
