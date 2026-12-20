import { t, type MessageKey } from "../i18n/i18n";
import { type Hue, sidebarRail } from "./chrome";
import { Icon, type IconName } from "./icons";

export interface ViewTab {
  readonly id: string;
  readonly label: MessageKey;
  readonly icon: IconName;
  /** The view's colour: its tab's icon tile and its card share it. */
  readonly hue: Hue;
  /** A number the label shows ("Needs review (3)"); the label then has a {count} placeholder. */
  readonly count?: number;
  /** A new page: "New" beside the label, a dot in the rail. */
  readonly isNew?: boolean;
}

/** Tabs under one heading. A group without a heading sits apart at the end (Data). */
export interface ViewTabGroup {
  readonly id: string;
  readonly heading?: MessageKey;
  readonly tabs: readonly ViewTab[];
}

interface Props {
  readonly groups: readonly ViewTabGroup[];
  readonly active: string;
  readonly onSelect: (id: string) => void;
}

/**
 * Accessible tabs: roving tabindex, the arrow keys, Home and End move and select across every group
 * in order. Panels are the caller's. The list is vertical in the sidebar and a row in the top bar,
 * so both arrow pairs work. Group headings are text, not controls (RD3).
 */
export function ViewTabs({ groups, active, onSelect }: Props) {
  const tabs = groups.flatMap((group) => group.tabs);
  const rail = sidebarRail.value;
  const onKeyDown = (event: KeyboardEvent, index: number): void => {
    let next = index;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (index + 1) % tabs.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = (index + tabs.length - 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const tab = tabs[next];
    if (tab !== undefined) {
      onSelect(tab.id);
      document.getElementById(`tab-${tab.id}`)?.focus();
    }
  };

  const button = (tab: ViewTab, index: number) => {
    const text = tab.count === undefined ? t(tab.label) : t(tab.label, { count: tab.count });
    const label = tab.isNew === true ? t("nav.newLabel", { page: text }) : text;

    return (
    <button
      key={tab.id}
      type="button"
      role="tab"
      id={`tab-${tab.id}`}
      class="tab"
      aria-selected={tab.id === active}
      aria-controls={`panel-${tab.id}`}
      // In the rail the text is hidden, so the name comes from aria-label (trap T13).
      aria-label={rail ? label : undefined}
      title={rail ? label : undefined}
      tabIndex={tab.id === active ? 0 : -1}
      onClick={() => {
        onSelect(tab.id);
      }}
      onKeyDown={(event) => {
        onKeyDown(event, index);
      }}
    >
      <span class={`tile hue-${tab.hue}`}>
        <Icon name={tab.icon} size={16} />
      </span>
      <span class="tab-label">{text}</span>
      {tab.isNew === true && (
        <span class="tab-new" aria-hidden="true">
          {t("nav.new")}
        </span>
      )}
      {tab.count !== undefined && tab.count > 0 && (
        <span class="tab-badge" aria-hidden="true">
          {tab.count}
        </span>
      )}
    </button>
    );
  };
  let index = 0;

  return (
    <div class="tabs" role="tablist" aria-label={t("nav.label")}>
      {groups.map((group) => (
        <div key={group.id} class={group.heading === undefined ? "tabs-group apart" : "tabs-group"} role="none">
          {group.heading !== undefined && (
            <p class="tabs-heading" role="none">
              {t(group.heading)}
            </p>
          )}
          {group.tabs.map((tab) => button(tab, index++))}
        </div>
      ))}
    </div>
  );
}
