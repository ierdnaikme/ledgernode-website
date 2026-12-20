// "Needs review": the
// transactions with active review reasons. A progress line and reason chips sit on top; the list,
// grouped by reason, sits beside the picked transaction's detail (`ListDetail`), where it is answered
// by a word or a button. Rows can be selected for the bulk bar. The detail opens the palette in review
// mode, and Delete opens its delete view. Everything the website sends is an item for the iPhone,
// which decides (D5). The tab shows only when the snapshot is minor 3 and lists the update and review
// kinds (see reviewAvailable).
import { useEffect, useRef, useState } from "preact/hooks";
import { openRoute, route, routeTo } from "../app/route";
import { registerShortcut } from "../app/shortcuts";
import { ViewHead } from "../app/chrome";
import { Icon } from "../app/icons";
import { showToast } from "../app/Toast";
import { SelectionBar, actionsFor, useSelection } from "../bulk/SelectionBar";
import { type BulkAction, maxSelection } from "../bulk/bulkEligibility";
import { changeLines, lineText, namesFrom } from "../edit/describe";
import { deleteKind, updateKind } from "../edit/kinds";
import { QuickEntry } from "../quick/QuickEntry";
import { undoSent } from "../quick/QuickOutbox";
import type { ChangeRequest } from "../quick/quickLoad";
import { type Choices, localToday } from "../entry/entryModel";
import { queryOf, readChoices } from "../entry/choices";
import { language } from "../i18n/current";
import { formatCount, formatDate, formatMoney } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { InboxClient } from "../inbox/client";
import type { ReportClient } from "../reports/run";
import { dataRevision } from "../net/sync";
import { ListDetail } from "../views/ListDetail";
import { useAsync, useKeepReady } from "../views/useAsync";
import { type Twin, keyOf, loadTwins } from "./duplicateTwins";
import { type Answer, planAnswer } from "./reviewActions";
import { type ReviewGroup, type ReviewItem, loadReview, reasonTitle, reviewItemId } from "./reviewData";
import { type Capabilities, ReviewDetail, type WaitingAnswer } from "./ReviewDetail";

export const reviewKind = "transaction.review.v1";

/** Whether the tab is offered: minor 3 and both the update and the review kinds in `accepts`. */
export function reviewAvailable(minor: number, accepts: readonly string[]): boolean {
  return minor >= 3 && accepts.includes(updateKind) && accepts.includes(reviewKind);
}

export { reasonTitle };

interface Props {
  readonly client: ReportClient;
  readonly inbox: InboxClient | undefined;
  readonly accepts: readonly string[];
  readonly today?: string | undefined;
}

/** One row of the list: a transaction under one reason. A transaction with two reasons has two rows. */
interface ListItem {
  readonly id: string;
  readonly item: ReviewItem;
}

interface Loaded {
  readonly groups: readonly ReviewGroup[];
  readonly choices: Choices;
  readonly twins: ReadonlyMap<string, readonly Twin[]>;
}

async function load(client: ReportClient): Promise<Loaded> {
  const query = queryOf(client);
  const groups = await loadReview(query);
  const twins = new Map<string, readonly Twin[]>();
  for (const group of groups) {
    if (group.reason !== "possible_duplicate") {
      continue;
    }
    for (const item of group.items) {
      twins.set(item.id, await loadTwins(query, await keyOf(query, item)));
    }
  }

  return { groups, choices: await readChoices(client), twins };
}

export function ReviewView({ client, inbox, accepts, today }: Props) {
  // A new snapshot reloads the groups without remounting: an open palette and the selection stay.
  const revision = dataRevision.value;
  const loaded = useKeepReady(useAsync(() => load(client), [client, revision]));
  const picked = useSelection();
  const selected = picked.selected;
  const [bulk, setBulk] = useState<{ readonly action: BulkAction; readonly ids: readonly string[] } | null>(null);
  const hasSelection = selected.length > 0;
  const clearSelection = picked.clear;
  useEffect(() => (hasSelection ? registerShortcut("escape", clearSelection) : undefined), [hasSelection]);
  const [status, setStatus] = useState<ReadonlyMap<string, string>>(() => new Map());
  // The palette, for one row: review mode, or its delete view.
  const [palette, setPalette] = useState<ChangeRequest | null>(null);
  const caps: Capabilities = { update: accepts.includes(updateKind), review: accepts.includes(reviewKind), delete: accepts.includes(deleteKind) };

  const say = (key: string, message: string): void => {
    setStatus((old) => new Map(old).set(key, message));
  };
  /**
   * Sends one answer. Once it is sent, `then` is shown (RD11: the next unanswered row, or the answered
   * row itself when none is left), and Undo withdraws it and shows the answered row (`back`) again.
   */
  const answer = async (reason: string, id: string, a: Answer, choices: Choices, then: string, back: string): Promise<void> => {
    const key = `${reason}-${id}`;
    if (inbox === undefined) {
      return;
    }
    const planned = await planAnswer(queryOf(client), id, a, choices, today ?? localToday(), inbox.pending.value);
    if (!planned.ok) {
      say(key, t(planned.message));

      return;
    }
    try {
      const sent = await inbox.propose(planned.change);
      say(key, "");
      openRoute(routeTo("review", { item: then }), { replace: true });
      showToast({
        message: t("review.sent"),
        undo: async () => {
          await undoSent(inbox, [sent.itemId]);
          openRoute(routeTo("review", { item: back }), { replace: true });
        },
      });
    } catch {
      say(key, t("entry.failed"));
    }
  };
  // What waits for this transaction, in words: the change lines of its waiting item.
  const waitingFor = (id: string, choices: Choices): WaitingAnswer | null => {
    if (inbox === undefined) {
      return null;
    }
    const waiting = inbox.pending.value.find((p) => p.transactionId === id);
    if (waiting === undefined) {
      return null;
    }
    const change = inbox.entries.value?.find((e) => e.itemId === waiting.itemId)?.change;
    const lines = change === null || change === undefined ? [] : changeLines(change, namesFrom(choices), false).map(lineText);

    return { itemId: waiting.itemId, what: lines.length > 0 ? lines.join(", ") : t(`edit.marker.${waiting.kind}`) };
  };
  const groups = loaded.status === "ready" ? loaded.value.groups : [];
  const flagged = new Set(groups.flatMap((g) => g.items.map((i) => i.id)));
  const waitingIds = new Set(inbox?.pending.value.map((p) => p.transactionId) ?? []);
  // The rows in the order the page shows them, for a Shift-click range.
  const order = [...flagged];
  const open = order.filter((id) => !waitingIds.has(id)).length;
  const waitingCount = flagged.size - open;

  // The reason chips filter the list; a reason that is no longer flagged shows everything again.
  const [reasonFilter, setReasonFilter] = useState<string | null>(null);
  const shownReason = groups.some((g) => g.reason === reasonFilter) ? reasonFilter : null;
  const allRows: ListItem[] = groups.flatMap((g) => g.items.map((item) => ({ id: reviewItemId(g.reason, item.id), item })));
  const rows = shownReason === null ? allRows : allRows.filter((row) => row.item.reason === shownReason);
  // The picked row comes from the address (trap T7). Without one, the first unanswered row shows,
  // but only beside the list: a narrow layout opens no sheet for a row the owner did not pick.
  const asked = route.value.view === "review" ? (route.value.params.item ?? null) : null;
  const explicit = asked !== null && allRows.some((row) => row.id === asked) ? asked : null;
  const fallback = (rows.find((row) => !waitingIds.has(row.item.id)) ?? rows[0])?.id ?? null;
  const pickedId = explicit ?? fallback;
  const pickedRow = allRows.find((row) => row.id === pickedId);
  const shownIndex = rows.findIndex((row) => row.id === pickedId);
  /** The next row after `fromId` in list order (wrapping) whose transaction has nothing waiting, other than `skipTx`. */
  const nextOpen = (fromId: string, skipTx: string): string | null => {
    const start = rows.findIndex((row) => row.id === fromId);
    for (let step = 1; step <= rows.length; step++) {
      const row = rows[(start + step + rows.length) % rows.length];
      if (row !== undefined && row.id !== fromId && row.item.id !== skipTx && !waitingIds.has(row.item.id)) {
        return row.id;
      }
    }

    return null;
  };
  const show = (id: string): void => {
    openRoute(routeTo("review", { item: id }), { replace: true });
  };
  // Whether the Shift key was down on the click that is about to change a checkbox.
  const shift = useRef(false);

  const selectOnX = (event: KeyboardEvent): void => {
    const row = event.target;
    if (!(row instanceof HTMLElement) || !row.classList.contains("ld-row") || event.key.toLowerCase() !== "x" || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const id = allRows.find((r) => r.id === row.dataset["rowId"])?.item.id;
    if (id !== undefined) {
      event.preventDefault();
      picked.toggle(id);
    }
  };

  const renderRow = ({ item }: ListItem) => {
    const title = item.payeeName ?? "";
    const amount = formatMoney(item.signedMinor, item.currency, language);
    const waits = waitingIds.has(item.id);
    const ticked = selected.includes(item.id);

    return (
      <div class={`review-item${waits ? " done" : ""}${ticked ? " chk" : ""}`} data-transaction-id={item.id} data-reason={item.reason}>
        <input
          type="checkbox"
          class="tx-select"
          data-transaction-id={item.id}
          aria-label={t("bulk.selectRow", { row: `${formatDate(item.date, language)} ${title} ${amount}` })}
          checked={ticked}
          onClick={(event) => {
            shift.current = event.shiftKey;
          }}
          onChange={() => {
            picked.toggle(item.id, shift.current ? order : undefined);
            shift.current = false;
          }}
        />
        <span class="ri-main">
          <span class="ri-title">{title === "" ? <span class="muted">{t("review.noPayeeShown")}</span> : title}</span>
          <span class="ri-meta">
            {formatDate(item.date, language)} · {item.accountName}
          </span>
        </span>
        <span class="ri-end">
          <span class="number ri-amount">{amount}</span>
          {waits && (
            <span class="pill-wait ri-wait" data-waiting-row={item.id}>
              <Icon name="clock" size={11} />
              {t("review.waitingBadge")}
            </span>
          )}
        </span>
      </div>
    );
  };

  const detail = (choices: Choices, twins: ReadonlyMap<string, readonly Twin[]>) => {
    if (pickedRow === undefined || inbox === undefined) {
      return null;
    }
    const { item } = pickedRow;
    const said = status.get(`${item.reason}-${item.id}`);

    return (
      <ReviewDetail
        key={pickedRow.id}
        item={item}
        choices={choices}
        caps={caps}
        pending={inbox.pending.value}
        waiting={waitingFor(item.id, choices)}
        twins={twins.get(item.id)}
        status={said === undefined || said === "" ? null : said}
        today={today}
        query={queryOf(client)}
        revision={revision}
        position={shownIndex < 0 ? null : { index: shownIndex, total: rows.length }}
        onStep={(delta) => {
          const row = rows[shownIndex + delta];
          if (row !== undefined) {
            show(row.id);
          }
        }}
        onSkip={() => {
          const next = nextOpen(pickedRow.id, item.id);
          if (next !== null) {
            show(next);
          }
        }}
        onAnswer={(a) => {
          // RD11: move on to the next unanswered row; with none left, stay on this one, so its waiting
          // line shows.
          void answer(item.reason, item.id, a, choices, nextOpen(pickedRow.id, item.id) ?? pickedRow.id, pickedRow.id);
        }}
        onDelete={() => {
          setPalette({ transactionId: item.id, mode: "delete", reviewReason: item.reason });
        }}
        onOpen={() => {
          setPalette({ transactionId: item.id, mode: "edit", reviewReason: item.reason });
        }}
        onWithdraw={(itemId) => {
          void undoSent(inbox, [itemId]);
        }}
      />
    );
  };

  const chip = (reason: string | null, label: string, count: number) => (
    <button
      key={reason ?? "all"}
      type="button"
      class="quick-chip rv-chip"
      id={`review-chip-${reason ?? "all"}`}
      data-reason={reason ?? undefined}
      aria-pressed={shownReason === reason}
      onClick={() => {
        setReasonFilter(reason);
      }}
    >
      <span>{label}</span>
      <span class="rv-chip-count">{formatCount(count, language)}</span>
    </button>
  );
  // A group's heading: the reason with its colour dot, and how many of its rows are still to answer.
  const groupLabel = (reason: string) => {
    const left = groups.find((g) => g.reason === reason)?.items.filter((i) => !waitingIds.has(i.id)).length ?? 0;

    return (
      <span class="rv-group" data-reason={reason}>
        <span class="rv-group-title">{reasonTitle(reason)}</span>
        <span class="rv-group-count">
          {left === 0 ? t("review.groupAnswered") : left === 1 ? t("review.toAnswerOne") : t("review.toAnswerOther", { count: left })}
        </span>
      </span>
    );
  };
  const listFooter = (
    <>
      <span id="review-flagged">{flagged.size === 1 ? t("review.flaggedOne") : t("review.flaggedOther", { count: flagged.size })}</span>
      <span class="ld-keys">
        <kbd>J</kbd> <kbd>K</kbd> {t("review.keysMove")} · <kbd>X</kbd> {t("review.keysSelect")}
      </span>
    </>
  );

  return (
    <section class="card" id="review-view" aria-labelledby="review-heading">
      <ViewHead id="review-heading" icon="flag" hue="rose" actions={<span class="rv-head-hint">{t("review.answersWait")}</span>}>
        {t("review.heading")}
        {open > 0 && (
          <span class="r-count" id="review-open-count">
            {formatCount(open, language)}
          </span>
        )}
      </ViewHead>
      {loaded.status === "error" && <p class="error">{t("views.error")}</p>}
      {loaded.status === "loading" && <p role="status">{t("views.loading")}</p>}
      {loaded.status === "ready" && inbox !== undefined && (
        <div onKeyDown={selectOnX}>
          {bulk !== null && (
            <QuickEntry
              key={`bulk-${bulk.action}`}
              client={client}
              inbox={inbox}
              bulk={{ ids: bulk.ids, action: bulk.action, actions: actionsFor(accepts), onDone: picked.finish }}
              today={today}
              onClose={() => {
                setBulk(null);
              }}
            />
          )}
          {palette !== null && (
            <QuickEntry
              key={`${palette.transactionId}-${palette.mode}`}
              client={client}
              inbox={inbox}
              change={palette}
              accepts={accepts}
              today={today}
              onClose={() => {
                setPalette(null);
              }}
            />
          )}
          {groups.length === 0 ? (
            <p id="review-empty" class="r-empty">
              {t("review.empty")}
            </p>
          ) : (
            <>
              {open === 0 && (
                <p id="review-empty" class="r-empty">
                  <Icon name="check" size={16} />
                  {t("review.allAnswered")}
                </p>
              )}
              <div id="review-progress" class="rv-progress">
                <p>
                  {open === 1 ? t("review.toAnswerOne") : t("review.toAnswerOther", { count: open })}
                  {waitingCount > 0 && ` · ${waitingCount === 1 ? t("review.waitingOne") : t("review.waitingOther", { count: waitingCount })}`}
                </p>
                <div class="rv-bar">
                  <span style={{ width: `${String((100 * waitingCount) / flagged.size)}%` }} />
                </div>
              </div>
              <div id="review-chips" class="rv-chips" role="group" aria-label={t("review.chips")}>
                {chip(null, t("review.chipAll"), allRows.length)}
                {groups.map((g) => chip(g.reason, reasonTitle(g.reason), g.items.length))}
              </div>
              <ListDetail
                id="review"
                label={t("review.listLabel")}
                rows={rows}
                picked={pickedId}
                openSheet={explicit !== null}
                onPick={(id) => {
                  openRoute(routeTo("review", { item: id }));
                }}
                groupOf={(row) => ({ key: row.item.reason, label: groupLabel(row.item.reason) })}
                listFooter={listFooter}
                renderRow={renderRow}
                detail={detail(loaded.value.choices, loaded.value.twins)}
                detailLabel={t("review.detailLabel")}
                placeholder={<p class="hint">{t("review.pickOne")}</p>}
              />
            </>
          )}
        </div>
      )}
      {hasSelection && inbox !== undefined && (
        <SelectionBar
          count={selected.length}
          matching={flagged.size}
          actions={actionsFor(accepts)}
          notSent={picked.notSent}
          onAction={(action) => {
            setBulk({ action, ids: selected });
          }}
          onSelectAll={() => {
            picked.set(order.slice(0, maxSelection));
          }}
          onClear={picked.clear}
        />
      )}
    </section>
  );
}
