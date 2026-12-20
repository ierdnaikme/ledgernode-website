import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { openRoute, route, routeTo } from "../app/route";
import { AccountHeader } from "./AccountHeader";
import { loadRunningBalances, runningBalanceAccount } from "./runningBalance";
import { QuickEntry } from "../quick/QuickEntry";
import { registerShortcut } from "../app/shortcuts";
import { Icon } from "../app/icons";
import { language } from "../i18n/current";
import { formatCount, formatDate, formatMoney, formatMonth } from "../i18n/format";
import { type MessageKey, t } from "../i18n/i18n";
import type { ReportClient } from "../reports/run";
import { FilterBuilder, filterText, presetLabel, typeLabel } from "./FilterBuilder";
import {
  addFilter,
  anythingActive,
  choosePeriod,
  chooseSort,
  clearAll,
  datePresets,
  filters,
  periodChoice,
  quickFilters,
  type QuickType,
  quickTypes,
  removeFilter,
  routeFilterFor,
  showAccount,
  replaceFilter,
  rowLimit,
  searchText,
  setSearch,
  showMore,
  sortChoice,
  todayLocal,
  toggleType,
  typeChoice,
} from "./filters";
import { SortHeader } from "./sort";
import { loadActiveReviewIds, loadOptions, loadTransactions, type TransactionRow, type TransactionsPage } from "./transactionsQuery";
import { signedMoney } from "./Figures";
import { useAsync, useKeepReady } from "./useAsync";
import type { Entry, InboxClient } from "../inbox/client";
import { dataRevision } from "../net/sync";
import { WaitingChip, WaitingPanel, waitingOpen } from "./WaitingPanel";
import { FileDropZone, FileImportButton } from "../files/DropZone";
import { fileAccepted } from "../spec/file";
import type { ChangeRequest } from "../quick/quickLoad";
import { deleteKind, markerText, updateKind } from "../edit/kinds";
import type { PendingChange } from "../inbox/pending";
import { SelectionBar, actionsFor, useSelection } from "../bulk/SelectionBar";
import { type BulkAction, maxSelection } from "../bulk/bulkEligibility";

/** The proposal kind this browser builds; the form shows only when the phone lists it (W6). */
export const acceptedKind = "transaction.create.v1";

/** What the view needs to offer "Add transaction" and show the waiting entries. */
export interface EntryProps {
  /** The snapshot says the phone takes new transactions (W6). */
  readonly accepts: boolean;
  /** The session's outbox; absent until it runs. */
  readonly inbox?: InboxClient | undefined;
  /** Every kind the snapshot says the phone takes (`inbox.accepts`); the row actions use the change kinds. */
  readonly kinds?: readonly string[] | undefined;
}

/** What a row needs to open the palette for its change, and to be selected. */
interface RowChanges {
  readonly pending: readonly PendingChange[];
  readonly onRequest: (request: ChangeRequest) => void;
  /** The bulk selection (E12); absent when the phone takes no change kind. */
  readonly selection?: Selection | undefined;
}

interface Selection {
  readonly selected: readonly string[];
  /** With the rows in list order, a Shift-click selects the range from the last ticked row. */
  readonly toggle: (id: string, range?: readonly string[]) => void;
}

function categoryText(row: TransactionRow): string {
  if (row.isSplit) {
    return t("transactions.split");
  }
  if (row.type === "transfer") {
    return row.toAccountName === null ? typeLabel(row.type) : t("transactions.transferTo", { account: row.toAccountName });
  }

  return row.categoryName ?? (row.type === "balance_adjustment" || row.type === "opening_balance" ? typeLabel(row.type) : "");
}

const quickTypeKeys = {
  expense: "transactions.quick.expense",
  income: "transactions.quick.income",
  refund: "transactions.quick.refund",
  transfer: "transactions.quick.transfer",
} as const satisfies Record<QuickType, MessageKey>;

/** "new" while a filter is being built, a chip's key while that chip is edited. */
type Builder = "new" | number | null;

export function TransactionsView({ client, entry }: { readonly client: ReportClient; readonly entry?: EntryProps | undefined }) {
  const [builder, setBuilder] = useState<Builder>(null);
  // The palette: closed, open for a new entry, or open to correct a waiting entry (sending replaces it).
  const [adding, setAdding] = useState<false | true | { readonly entry: Entry }>(false);
  const isWaitingOpen = waitingOpen.value;
  const inbox = entry?.inbox;
  const [changing, setChanging] = useState<ChangeRequest | null>(null);
  // The selection is this view's state: a new data revision, a palette and the Waiting panel leave it alone.
  const picked = useSelection();
  const selected = picked.selected;
  const [bulk, setBulk] = useState<{ readonly action: BulkAction; readonly ids: readonly string[] } | null>(null);
  // A new data revision does not remount this view (the palette, the panel, the filter builder and
  // the selection stay as they are); the queries below run again. Leaving for another tab or a lock closes the panel.
  const revision = dataRevision.value;
  useEffect(
    () => () => {
      waitingOpen.value = false;
    },
    [],
  );
  const canAdd = entry?.accepts === true && inbox !== undefined;
  useEffect(() => {
    if (!canAdd) {
      return undefined;
    }

    return registerShortcut("n", () => {
      setAdding(true);
    });
  }, [canAdd]);
  const canChange = (entry?.kinds ?? []).some((kind) => kind === updateKind || kind === deleteKind);
  // A file is offered only when the phone takes it (mirror.md section 9).
  const canImport = (entry?.kinds ?? []).includes(fileAccepted) && inbox !== undefined;
  const hasSelection = selected.length > 0 && canChange;
  const clearSelection = picked.clear;
  useEffect(() => (hasSelection ? registerShortcut("escape", clearSelection) : undefined), [hasSelection]);
  const options = useKeepReady(useAsync(() => loadOptions(client), [client, revision]));
  const active = filters.value;
  // The route's account (RD6): it replaces the filters with one chip; removing or editing that chip
  // drops the parameter (replace, not push). An unknown account drops it too.
  const routeAccount = route.value.params.account;
  const applied = useRef<string | undefined>(undefined);
  const shownAccount = routeAccount === undefined ? undefined : routeFilterFor(routeAccount, active);
  useEffect(() => {
    if (routeAccount === undefined || options.status !== "ready") {
      return;
    }
    if (routeFilterFor(routeAccount, filters.value) !== undefined) {
      applied.current = routeAccount;

      return;
    }
    const account = options.value.accounts.find((candidate) => candidate.id === routeAccount);
    if (applied.current === routeAccount || account === undefined) {
      applied.current = undefined;
      openRoute(routeTo("transactions"), { replace: true });

      return;
    }
    applied.current = routeAccount;
    showAccount(account.id, account.name);
  }, [routeAccount, options.status, active]);
  const types = typeChoice.value;
  const period = periodChoice.value;
  const search = searchText.value;
  const sort = sortChoice.value;
  const limit = rowLimit.value;
  const all = useMemo(() => [...quickFilters(types, period, todayLocal()), ...active], [types, period, active]);
  const result = useAsync(
    () => loadTransactions(client, { filters: all, search, sort, limit }),
    [client, all, search, sort, limit, revision],
  );
  // Keep the last page on screen while the next one loads, so typing in the search box does not
  // flash the table away.
  const last = useRef<TransactionsPage | null>(null);
  if (result.status === "ready") {
    last.current = result.value;
  }
  const page = result.status === "ready" ? result.value : last.current;
  // RD6: with only the route's account chip, newest first, the Account column becomes the running balance.
  const runningAccount = runningBalanceAccount({ filters: active, types, period, search, sort });
  const runningIds = runningAccount === null || result.status !== "ready" ? "" : result.value.rows.map((row) => row.id).join(",");
  const running = useAsync(
    () =>
      runningAccount === null || runningIds === ""
        ? Promise.resolve(null)
        : loadRunningBalances(client, runningAccount, runningIds.split(",")),
    [client, runningAccount, runningIds, revision],
  );
  const runningValues = runningAccount !== null && running.status === "ready" ? running.value : null;
  const shownRowIds = result.status === "ready" ? result.value.rows.map((row) => row.id).join(",") : "";
  const reviewFlags = useAsync(
    () => (shownRowIds === "" ? Promise.resolve(new Set<string>()) : loadActiveReviewIds(client, shownRowIds.split(","))),
    [client, shownRowIds, revision],
  );
  const flaggedIds = reviewFlags.status === "ready" ? reviewFlags.value : new Set<string>();
  const editing = typeof builder === "number" ? active.find((filter) => filter.key === builder) : undefined;
  const builderOpen = options.status === "ready" && (builder === "new" || editing !== undefined);

  const closeBuilder = (): void => {
    const back = typeof builder === "number" ? `transactions-chip-${String(builder)}` : "transactions-add-filter";
    setBuilder(null);
    document.getElementById(back)?.focus();
  };

  return (
    <div class="view-stack" id="transactions-view">
      {canImport && <FileDropZone inbox={inbox} targetId="transactions-view" />}
      {routeAccount !== undefined && shownAccount !== undefined && <AccountHeader client={client} accountId={routeAccount} />}
      <section class="card" aria-labelledby="transactions-heading">
        <ViewHead
          id="transactions-heading"
          icon="list"
          hue="indigo"
          actions={
            <>
              {/* Before the chip: the Waiting panel is anchored under the chip, which stays by "Add transaction". */}
              {canImport && <FileImportButton inbox={inbox} />}
              {inbox !== undefined && (
                <WaitingChip
                  entries={inbox.entries.value}
                  imported={inbox.imported.value}
                  open={isWaitingOpen}
                  onOpen={() => {
                    // The open panel is modal: a click on the chip lands on its backdrop, which closes it.
                    waitingOpen.value = true;
                  }}
                />
              )}
              {entry?.accepts === true && (
                <button
                  type="button"
                  id="entry-open"
                  disabled={inbox === undefined}
                  onClick={() => {
                    setAdding(true);
                  }}
                >
                  <Icon name="plus" size={16} />
                  <span>{t("entry.add")}</span>
                </button>
              )}
            </>
          }
        >
          {t("transactions.heading")}
        </ViewHead>
        {entry !== undefined && !entry.accepts && (
          <p class="hint" id="entry-update">
            {t("entry.update")}
          </p>
        )}
      {entry?.accepts === true && adding !== false && inbox !== undefined && (
        <QuickEntry
          key={adding === true ? "new" : adding.entry.itemId}
          client={client}
          inbox={inbox}
          initialProposal={adding === true ? undefined : (adding.entry.proposal ?? undefined)}
          replaces={adding === true ? undefined : adding.entry.itemId}
          replacesState={adding === true ? undefined : adding.entry.state}
          reason={adding === true ? undefined : adding.entry.reason}
          onClose={() => {
            setAdding(false);
          }}
        />
      )}
      {entry !== undefined && changing !== null && inbox !== undefined && (
        <QuickEntry
          key={`${changing.transactionId}-${changing.mode}-${changing.waitingItemId ?? ""}`}
          client={client}
          inbox={inbox}
          change={changing}
          accepts={entry.kinds ?? []}
          onClose={() => {
            setChanging(null);
          }}
        />
      )}
      {entry !== undefined && bulk !== null && inbox !== undefined && (
        <QuickEntry
          key={`bulk-${bulk.action}`}
          client={client}
          inbox={inbox}
          bulk={{ ids: bulk.ids, action: bulk.action, actions: actionsFor(entry.kinds ?? []), onDone: picked.finish }}
          onClose={() => {
            setBulk(null);
          }}
        />
      )}
      {isWaitingOpen && inbox !== undefined && (
        <WaitingPanel
          client={client}
          inbox={inbox}
          onClose={() => {
            waitingOpen.value = false;
          }}
          onEditEntry={(waiting) => {
            waitingOpen.value = false;
            setChanging(null);
            setAdding({ entry: waiting });
          }}
          onEditChange={(request) => {
            waitingOpen.value = false;
            setAdding(false);
            setChanging(request);
          }}
        />
      )}
      <div class="filter-panel">
        <div class="tx-filter-top">
          <div class="field search-field">
            <label for="transactions-search" class="visually-hidden">
              {t("transactions.search")}
            </label>
            <Icon name="search" size={18} />
            <input
              id="transactions-search"
              type="search"
              autocomplete="off"
              placeholder={t("transactions.search")}
              value={search}
              onInput={(event) => {
                setSearch(event.currentTarget.value);
              }}
            />
          </div>
          <div class="filter-bar" role="group" aria-label={t("transactions.filters")}>
            <ul class="chips" id="transactions-chips">
              {active.map((filter) => {
                const text = filterText(filter);
                const open = builder === filter.key;

                return (
                  <li key={filter.key} class={open ? "chip editing" : "chip"}>
                    <button
                      type="button"
                      class="chip-edit"
                      id={`transactions-chip-${String(filter.key)}`}
                      aria-label={t("transactions.editFilter", { filter: text })}
                      aria-expanded={open}
                      disabled={options.status !== "ready"}
                      onClick={() => {
                        setBuilder(open ? null : filter.key);
                      }}
                    >
                      <span class="chip-text">{text}</span>
                    </button>
                    <button
                      type="button"
                      class="chip-remove"
                      aria-label={t("transactions.removeFilter", { filter: text })}
                      onClick={() => {
                        if (open) {
                          setBuilder(null);
                        }
                        removeFilter(filter.key);
                        document.getElementById("transactions-add-filter")?.focus();
                      }}
                    >
                      <Icon name="x" size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
            <button
              type="button"
              id="transactions-add-filter"
              class="add-filter"
              aria-expanded={builder === "new"}
              disabled={options.status !== "ready"}
              onClick={() => {
                setBuilder(builder === "new" ? null : "new");
              }}
            >
              <Icon name="plus" size={16} />
              <span>{t("transactions.addFilter")}</span>
            </button>
            {anythingActive() && (
              <button
                type="button"
                id="transactions-clear"
                class="text-button"
                onClick={() => {
                  setBuilder(null);
                  clearAll();
                  document.getElementById("transactions-search")?.focus();
                }}
              >
                {t("transactions.clearAll")}
              </button>
            )}
          </div>
        </div>
        <div class="quick-filters">
          <div class="quick-group" role="group" aria-labelledby="quick-type-label">
            <span id="quick-type-label" class="quick-label">
              {t("transactions.quick.type")}
            </span>
            {quickTypes.map((type) => {
              const pressed = types.includes(type);

              return (
                <button
                  key={type}
                  type="button"
                  class="quick-chip"
                  aria-pressed={pressed}
                  data-type={type}
                  onClick={() => {
                    toggleType(type);
                  }}
                >
                  {pressed && <Icon name="check" size={14} />}
                  <span>{t(quickTypeKeys[type])}</span>
                </button>
              );
            })}
          </div>
          <div class="quick-group" role="group" aria-labelledby="quick-period-label">
            <span id="quick-period-label" class="quick-label">
              {t("transactions.quick.period")}
            </span>
            {datePresets.map((preset) => {
              const pressed = period === preset;

              return (
                <button
                  key={preset}
                  type="button"
                  class="quick-chip"
                  aria-pressed={pressed}
                  data-preset={preset}
                  onClick={() => {
                    choosePeriod(preset);
                  }}
                >
                  {pressed && <Icon name="check" size={14} />}
                  <span>{presetLabel(preset)}</span>
                </button>
              );
            })}
          </div>
        </div>
        {builderOpen && (
          <FilterBuilder
            key={String(builder)}
            options={options.value}
            initial={editing}
            onSave={(filter) => {
              if (editing === undefined) {
                addFilter(filter);
              } else {
                replaceFilter(editing.key, filter);
              }
            }}
            onClose={closeBuilder}
          />
        )}
      </div>
      {result.status === "error" && <p class="error">{t("views.error")}</p>}
      {page === null && result.status === "loading" && <p role="status">{t("views.loading")}</p>}
      {page !== null && (
        <Results
          page={page}
          running={runningValues}
          flagged={flaggedIds}
          filtered={anythingActive()}
          busy={result.status === "loading"}
          waiting={(inbox?.entries.value?.length ?? 0) > 0}
          changes={
            inbox === undefined
              ? undefined
              : {
                  pending: inbox.pending.value,
                  onRequest: (request) => {
                    setAdding(false);
                    setChanging(request);
                  },
                  selection: canChange ? { selected, toggle: picked.toggle } : undefined,
                }
          }
        />
      )}
      {hasSelection && inbox !== undefined && (
        <SelectionBar
          count={selected.length}
          matching={page?.totals.count ?? 0}
          actions={actionsFor(entry?.kinds ?? [])}
          notSent={picked.notSent}
          onAction={(action) => {
            setBulk({ action, ids: selected });
          }}
          onSelectAll={() => {
            void loadTransactions(client, { filters: all, search, sort, limit: maxSelection }).then((matching) => {
              picked.set(matching.rows.map((row) => row.id));
            });
          }}
          onClear={picked.clear}
        />
      )}
      </section>
    </div>
  );
}

function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

/**
 * The transactions whose text the one-line layout cuts short (a `.clip` element narrower than its
 * text), measured again whenever the table changes size or `deps` change. Only those rows offer to
 * open, so a click never does nothing.
 */
function useClipped(table: { readonly current: HTMLTableElement | null }, deps: readonly unknown[]): ReadonlySet<string> {
  const [clipped, setClipped] = useState<ReadonlySet<string>>(() => new Set());
  useLayoutEffect(() => {
    const element = table.current;
    if (element === null) {
      return undefined;
    }
    const measure = (): void => {
      const next = new Set<string>();
      for (const cell of element.querySelectorAll<HTMLElement>(".clip")) {
        const id = cell.closest("tr")?.dataset["transactionId"];
        if (id !== undefined && cell.scrollWidth > cell.clientWidth) {
          next.add(id);
        }
      }
      setClipped((old) => (sameMembers(old, next) ? old : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);

    return () => {
      observer.disconnect();
    };
    // The caller names what invalidates the measure: the rows shown and which of them are open.
  }, deps);

  return clipped;
}

interface ResultsProps {
  readonly page: TransactionsPage;
  /** Each row's running balance (RD6), shown after Amount as the last column; null shows the Account column. */
  readonly running?: ReadonlyMap<string, bigint> | null;
  /** Transaction ids with an active review reason. */
  readonly flagged: ReadonlySet<string>;
  /** True when any filter or search is active. */
  readonly filtered: boolean;
  readonly busy: boolean;
  readonly waiting: boolean;
  /** Present when the outbox runs: every row opens, and an open row offers its changes (M10b). */
  readonly changes?: RowChanges | undefined;
}

function Results({ page, running = null, flagged, filtered, busy, waiting, changes }: ResultsProps) {
  const { rows, totals } = page;
  const sort = { state: sortChoice.value, choose: chooseSort };
  const table = useRef<HTMLTableElement>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const clipped = useClipped(table, [rows, open]);
  const toggle = (id: string): void => {
    const next = new Set(open);
    if (!next.delete(id)) {
      next.add(id);
    }
    setOpen(next);
  };

  const selection = changes?.selection;
  const picked = new Set(selection?.selected ?? []);
  const order = rows.map((row) => row.id);
  // Whether the Shift key was down on the click that is about to change a checkbox.
  const shift = useRef(false);
  const columns = selection === undefined ? 7 : 8;
  const singleCurrency = totals.byCurrency.length === 1 ? totals.byCurrency[0] : undefined;
  const countText = totals.count === 1 ? t("transactions.count.one") : t("transactions.count.other", { count: formatCount(totals.count, language) });

  return (
    <div id="transactions-results" aria-busy={busy}>
      {filtered && rows.length > 0 && (
        <div class="tx-summary-strip">
          <span>
            {rows.length < totals.count
              ? t("transactions.summaryShowing", { count: countText, shown: formatCount(rows.length, language) })
              : countText}
          </span>
          {singleCurrency !== undefined && (
            <>
              <span>
                {t("transactions.summaryIn")}{" "}
                <strong class="tx-in-val">+{formatMoney(singleCurrency.inMinor, singleCurrency.currency, language)}</strong>
              </span>
              <span>
                {t("transactions.summaryOut")}{" "}
                <strong class="tx-out-val">−{formatMoney(singleCurrency.outMinor, singleCurrency.currency, language)}</strong>
              </span>
            </>
          )}
        </div>
      )}
      {rows.length === 0 ? (
        <p id="transactions-empty">{t("transactions.empty")}</p>
      ) : (
        <table class={running === null ? "transactions" : "transactions with-running"} id="transactions-table" ref={table}>
          <caption class="visually-hidden">{t("transactions.caption")}</caption>
          <thead>
            <tr>
              {selection !== undefined && (
                <th scope="col" class="col-select">
                  <span class="visually-hidden">{t("bulk.select")}</span>
                </th>
              )}
              <SortHeader column="date" label={t("transactions.date")} action={t("transactions.sortDate")} sort={sort} class="col-date" />
              <SortHeader column="payee" label={t("transactions.payee")} action={t("transactions.sortPayee")} sort={sort} class="col-payee" />
              <th scope="col" class="col-category">{t("transactions.category")}</th>
              {running === null && <th scope="col" class="col-account">{t("transactions.account")}</th>}
              <th scope="col" class="wide-only col-note">{t("transactions.note")}</th>
              <th scope="col" class="wide-only col-tags">{t("transactions.tags")}</th>
              <SortHeader column="amount" label={t("transactions.amount")} action={t("transactions.sortAmount")} sort={sort} class="number col-amount" />
              {running !== null && (
                <th scope="col" class="number col-running" id="transactions-running-header">
                  {t("transactions.account.running")}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.flatMap((row) => {
              const isOpen = open.has(row.id);
              // With the outbox running every row opens the palette (QD14); without it a cut-short row expands.
              const openable = changes !== undefined;
              const expandable = !openable && (isOpen || clipped.has(row.id));
              const marker = changes === undefined ? null : markerText(row.id, changes.pending);
              // A cut-short row shows each cell's whole text on hover, and opens on a click or a key.
              const full = (text: string): string | undefined => ((expandable || openable) && !isOpen && text !== "" ? text : undefined);
              const state = `${isOpen ? " open" : ""}${expandable || openable ? " expandable" : ""}`;
              const activate = (): void => {
                if (changes !== undefined) {
                  changes.onRequest({ transactionId: row.id, mode: "edit" });
                } else {
                  toggle(row.id);
                }
              };
              const onClick =
                expandable || openable
                  ? (): void => {
                      // Selecting text in a row is not a request to open it.
                      if ((window.getSelection()?.toString() ?? "") === "") {
                        activate();
                      }
                    }
                  : undefined;
              const payee = row.payeeName ?? "";
              const category = categoryText(row);
              const note = row.note ?? "";
              const minor = BigInt(row.signedMinor);
              const isTransfer = row.type === "transfer";
              const isPositive = !isTransfer && minor > 0n;
              const isFlagged = flagged.has(row.id);

              return [
                <tr
                  key={row.id}
                  class={`tx-row${state}`}
                  data-transaction-id={row.id}
                  tabIndex={expandable || openable ? 0 : undefined}
                  aria-expanded={expandable ? isOpen : undefined}
                  aria-haspopup={openable ? "dialog" : undefined}
                  onClick={onClick}
                  onKeyDown={
                    expandable || openable
                      ? (event) => {
                          if (event.target !== event.currentTarget || event.metaKey || event.ctrlKey || event.altKey) {
                            return;
                          }
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            activate();
                          } else if (event.key.toLowerCase() === "x" && selection !== undefined) {
                            // X ticks the focused row (QD9).
                            event.preventDefault();
                            selection.toggle(row.id);
                          }
                        }
                      : undefined
                  }
                >
                  {selection !== undefined && (
                    <td class="col-select">
                      <input
                        type="checkbox"
                        class="tx-select"
                        data-transaction-id={row.id}
                        aria-label={t("bulk.selectRow", { row: `${formatDate(row.date, language)} ${payee} ${formatMoney(row.signedMinor, row.currency, language)}` })}
                        checked={picked.has(row.id)}
                        onClick={(event) => {
                          event.stopPropagation();
                          shift.current = event.shiftKey;
                        }}
                        onChange={() => {
                          selection.toggle(row.id, shift.current ? order : undefined);
                          shift.current = false;
                        }}
                      />
                    </td>
                  )}
                  <td class="clip muted">
                    {formatDate(row.date, language)}
                    {row.reportingDate !== null && row.reportingDate.slice(0, 7) !== row.date.slice(0, 7) && (
                      <span class="muted">
                        {" · "}
                        {t("transactions.countsInMonth", { month: formatMonth(row.reportingDate.slice(0, 7), language) })}
                      </span>
                    )}
                  </td>
                  <td class="clip tx-payee" title={full(payee)}>
                    {marker !== null && (
                      <span class="change-marker" data-marker={row.id} role="img" aria-label={marker} title={marker}>
                        <Icon name="clock" size={13} />
                        <span class="visually-hidden">{marker}</span>
                      </span>
                    )}
                    {payee}
                    {isFlagged && <span class="tx-review-badge">{t("transactions.needsReviewBadge")}</span>}
                  </td>
                  <td class={isTransfer ? "clip muted" : "clip"} title={full(category)}>
                    {category}
                  </td>
                  {running === null && (
                    <td class="clip" title={full(row.accountName)}>
                      {row.accountName}
                    </td>
                  )}
                  <td class="wide-only tx-note clip muted" title={full(note)}>
                    {note}
                  </td>
                  <td class="wide-only tx-tags">
                    {row.tags.length > 0 && (
                      <ul class="tag-list clip" title={full(row.tags.join(", "))}>
                        {row.tags.map((tag) => (
                          <li key={tag}>{tag}</li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td class={isTransfer ? "number nowrap tx-amount muted" : isPositive ? "number nowrap tx-amount pos" : "number nowrap tx-amount"}>
                    {isPositive ? signedMoney(minor, row.currency) : formatMoney(row.signedMinor, row.currency, language)}
                  </td>
                  {running !== null && (
                    <td class="number nowrap tx-running">{running.has(row.id) ? formatMoney(running.get(row.id)!, row.currency, language) : ""}</td>
                  )}
                </tr>,
                // When the table is narrow the note and the tags drop below the row; here they are
                // hidden, and the two cells above are hidden there, so neither shows twice.
                row.note !== null || row.tags.length > 0 ? (
                  <tr key={`${row.id}-more`} class={`tx-extra${state}`} data-transaction-id={row.id} onClick={onClick}>
                    <td colSpan={columns - 2}>
                      <div class="tx-extra-line clip" title={full(note)}>
                        {row.note !== null && <span class="tx-note">{row.note}</span>}
                        {row.tags.length > 0 && (
                          <ul class="tx-tags tag-list">
                            {row.tags.map((tag) => (
                              <li key={tag}>{tag}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </td>
                  </tr>
                ) : null,
              ];
            })}
          </tbody>
        </table>
      )}
      {rows.length < totals.count && (
        <div class="show-more">
          <button type="button" id="transactions-show-more" class="outline" onClick={showMore}>
            {t("transactions.showMore")}
          </button>
          <span id="transactions-shown" class="hint">
            {t("transactions.shown", { shown: formatCount(rows.length, language), total: formatCount(totals.count, language) })}
          </span>
        </div>
      )}
      <div class="transactions-footer" id="transactions-footer">
        <p class="summary" id="transactions-count">
          {totals.count === 1 ? t("transactions.count.one") : t("transactions.count.other", { count: formatCount(totals.count, language) })}
        </p>
        {totals.byCurrency.length > 0 && (
          <>
            <h3 id="transactions-totals-heading">{t("transactions.totalsHeading")}</h3>
            <ul class="totals" id="transactions-totals" aria-labelledby="transactions-totals-heading">
              {totals.byCurrency.map((total) => (
                <li key={total.currency} data-currency={total.currency}>
                  {t("transactions.total", { currency: total.currency, amount: formatMoney(total.netMinor, total.currency, language) })}
                </li>
              ))}
            </ul>
          </>
        )}
        <p class="hint" id="transactions-not-summed">
          {t("transactions.notSummed")}
        </p>
        {waiting && (
          <p class="hint" id="transactions-not-waiting">
            {t("outbox.notCounted")}
          </p>
        )}
      </div>
    </div>
  );
}
