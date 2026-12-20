import { useEffect, useMemo, useState } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { Icon } from "../app/icons";
import { openRoute, route, routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatCount, formatDate, formatMoney, formatPercent } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { ReportClient } from "../reports/run";
import { Avatar, ChangeChip, type Share, ShareBar, shareFractions } from "./Figures";
import { todayLocal } from "./filters";
import { ListDetail } from "./ListDetail";
import { PayeeDetail } from "./PayeeDetail";
import {
  type DateWindow,
  dayBefore,
  filterPayees,
  isPayeeSort,
  keepPayee,
  loadPayeeName,
  loadPayeesPage,
  type PayeeFilter,
  payeeFilters,
  type PayeeSort,
  payeeSorts,
  type PayeesPage,
  payeesText,
  paymentsText,
  sharePayeeLimit,
  sortPayees,
} from "./payeesData";
import { activeKey, loadPeriodChoices, type Period, periodLabel, resolvePeriod } from "./period";
import { PeriodPicker } from "./PeriodPicker";
import { type ChartTheme, useChartTheme } from "./theme";
import { useAsync } from "./useAsync";

export function PayeesView({ client, currency }: { readonly client: ReportClient; readonly currency: string }) {
  const choices = useAsync(() => loadPeriodChoices(client, currency), [client, currency]);
  const ready = choices.status === "ready" ? choices.value : null;

  return (
    <section class="card" id="payees-view" aria-labelledby="payees-heading">
      <ViewHead id="payees-heading" icon="store" hue="amber" actions={ready === null ? undefined : <PeriodPicker choices={ready} currency={currency} inline />}>
        {t("payees.heading")}
      </ViewHead>
      {choices.status === "loading" && <p role="status">{t("views.loading")}</p>}
      {choices.status === "error" && <p class="error">{t("views.error")}</p>}
      {choices.status === "ready" &&
        (ready === null ? (
          <p id="payees-empty">{t("payees.noData", { currency })}</p>
        ) : (
          <PayeesBody client={client} currency={currency} period={resolvePeriod(ready, activeKey(ready, currency))} />
        ))}
    </section>
  );
}

/** The top payees, everyone else and the spending without a payee, as share bar parts. */
function shareParts(page: PayeesPage, theme: ChartTheme): readonly Share[] {
  const { rows, withoutPayeeNetSpendingMinor } = page.snapshot;
  const top = rows.slice(0, sharePayeeLimit);
  const rest = rows.slice(sharePayeeLimit).reduce((sum, row) => sum + BigInt(row.netSpendingMinor), 0n);
  const parts: Share[] = top.map((row, index) => ({
    id: row.payeeID,
    label: row.name,
    value: BigInt(row.netSpendingMinor),
    colour: theme.palette[index] ?? theme.text,
  }));
  if (rest > 0n) {
    parts.push({ id: "everyone-else", label: t("payees.everyoneElse"), value: rest, colour: theme.palette[7] ?? theme.muted });
  }
  if (BigInt(withoutPayeeNetSpendingMinor) > 0n) {
    parts.push({ id: "without-payee", label: t("payees.withoutPayee"), value: BigInt(withoutPayeeNetSpendingMinor), colour: theme.grid });
  }

  return parts;
}

/** "Usually Groceries · paid every month", either part alone, or null when neither is known. */
function aboutText(category: string | null, everyMonth: boolean): string | null {
  if (category === null) {
    return everyMonth ? t("payeeDetail.everyMonthAlone") : null;
  }
  const usually = t("payeeDetail.usually", { category });

  return everyMonth ? `${usually} · ${t("payeeDetail.everyMonth")}` : usually;
}

/** "Compared with Aug 1, 2026 to Aug 31, 2026": the previous window's first and last day. */
function comparedWith(window: DateWindow): string {
  return t("payees.comparedWith", { from: formatDate(window.startDate, language), to: formatDate(dayBefore(window.endDateExclusive), language) });
}

function PayeesBody({ client, currency, period }: { readonly client: ReportClient; readonly currency: string; readonly period: Period }) {
  const { startDate, endDateExclusive, fromMonth, toMonth } = period;
  const today = todayLocal();
  const data = useAsync(
    () => loadPayeesPage(client, currency, { startDate, endDateExclusive, fromMonth, toMonth }, today),
    [client, currency, startDate, endDateExclusive, fromMonth, toMonth, today],
  );
  const theme = useChartTheme();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<PayeeSort>("amount");
  const [filter, setFilter] = useState<PayeeFilter>("all");
  const page = data.status === "ready" ? data.value : null;
  const parts = useMemo(() => (page === null ? [] : shareParts(page, theme)), [page, theme]);
  // The picked payee comes from the address (trap T7), so an ingest or a period change keeps it.
  const pickedID = route.value.view === "payees" ? (route.value.params.payee ?? null) : null;
  const listed = page?.snapshot.rows.find((row) => row.payeeID === pickedID) ?? null;
  // A payee the period's list does not hold (picked through "Jump to", or before a period change)
  // still shows; its name comes from the mirror.
  const lookup = useAsync(
    async () => (pickedID === null || listed !== null ? null : loadPayeeName(client, pickedID)),
    [client, pickedID, listed === null],
  );
  const unknown = pickedID !== null && listed === null && lookup.status === "ready" && lookup.value === null;
  useEffect(() => {
    if (unknown) {
      // An id that names no payee drops out of the address (RD1).
      openRoute(routeTo("payees"), { replace: true });
    }
  }, [unknown]);
  const label = periodLabel(period);

  if (data.status === "loading") {
    return <p role="status">{t("views.loading")}</p>;
  }
  if (data.status === "error" || page === null) {
    return <p class="error">{t("views.error")}</p>;
  }

  const { snapshot, marks, previous } = page;
  const pickedName = listed?.name ?? (lookup.status === "ready" ? lookup.value : null);
  const select = (id: string): void => {
    openRoute(routeTo("payees", { payee: id }));
  };
  // Search and the filter narrow the list; a picked payee they hide stays picked, its detail shown (YD7).
  const shown = sortPayees(
    filterPayees(snapshot.rows, search).filter((row) => keepPayee(filter, row.payeeID, marks)),
    sort,
    previous,
  ).map((row) => ({ ...row, id: row.payeeID }));
  const counts: Readonly<Record<PayeeFilter, number>> = {
    all: snapshot.rows.length,
    everyMonth: snapshot.rows.filter((row) => marks.everyMonth.has(row.payeeID)).length,
    new: snapshot.rows.filter((row) => marks.isNew.has(row.payeeID)).length,
  };
  const fractions = shareFractions(parts);
  const compared = comparedWith(page.previousWindow);

  const listHeader = (
    <div class="list-tools">
      <div class="list-tools-row">
        <div class="list-search">
          <label class="visually-hidden" for="payees-search">
            {t("payees.search")}
          </label>
          <Icon name="search" size={16} />
          <input
            id="payees-search"
            type="search"
            value={search}
            placeholder={t("payees.search")}
            onInput={(event) => {
              setSearch(event.currentTarget.value);
            }}
          />
        </div>
        <div class="list-sort">
          <label class="visually-hidden" for="payees-sort">
            {t("payees.sort")}
          </label>
          <select
            id="payees-sort"
            value={sort}
            onChange={(event) => {
              const value = event.currentTarget.value;
              if (isPayeeSort(value)) {
                setSort(value);
              }
            }}
          >
            {payeeSorts.map((key) => (
              <option key={key} value={key}>
                {t(`payees.sort.${key}`)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div class="list-filter" role="group" aria-label={t("payees.filter")}>
        {payeeFilters.map((key) => (
          <button
            key={key}
            type="button"
            id={`payees-filter-${key}`}
            class="filter-pill"
            aria-pressed={key === filter}
            onClick={() => {
              setFilter(key);
            }}
          >
            {t(`payees.filter.${key}`)} <span class="list-filter-count">{counts[key]}</span>
          </button>
        ))}
      </div>
    </div>
  );
  const listFooter = (
    <>
      <span id="payees-count">
        {shown.length === snapshot.rows.length
          ? payeesText(snapshot.rows.length, language)
          : t("payees.countOf", { shown: formatCount(shown.length, language), payees: payeesText(snapshot.rows.length, language) })}
      </span>
      <span class="ld-keys">
        <kbd>↑</kbd> <kbd>↓</kbd> {t("listDetail.toMove")}
      </span>
    </>
  );
  const pickedAbout = pickedID === null ? null : aboutText(page.usual.get(pickedID) ?? null, marks.everyMonth.has(pickedID));

  return (
    <>
      <div class="payees-summary-box">
        <p id="payees-summary">
          {t("payees.total", {
            amount: formatMoney(snapshot.netSpendingMinor, currency, language),
            payees: payeesText(snapshot.rows.length, language),
            period: label,
          })}
        </p>
        {BigInt(snapshot.withoutPayeeNetSpendingMinor) !== 0n && (
          <p class="payees-without" id="payees-without">
            {t("payees.without", {
              amount: formatMoney(snapshot.withoutPayeeNetSpendingMinor, currency, language),
            })}
          </p>
        )}
        {snapshot.rows.length > 0 && (
          <ShareBar
            id="payees-share"
            parts={parts}
            label={t("payees.shareLabel", {
              currency,
              period: label,
              parts: parts.map((part, index) => `${part.label} ${formatPercent(fractions[index] ?? 0, language)}`).join(", "),
            })}
          />
        )}
      </div>
      {snapshot.rows.length === 0 ? (
        <p id="payees-empty">{t("payees.empty", { currency, period: label })}</p>
      ) : (
        <ListDetail
          id="payees"
          label={t("payees.listHeading")}
          rows={shown}
          picked={pickedID}
          onPick={select}
          listHeader={listHeader}
          listFooter={listFooter}
          renderRow={(row) => {
            const category = page.usual.get(row.payeeID);
            const payments = paymentsText(row.transactionCount, language);

            return (
              <div class="payee-row" data-payee-id={row.payeeID}>
                <Avatar name={row.name} />
                <span class="pr-main">
                  <span class="pr-name">{row.name}</span>
                  <span class="pr-meta">{category === undefined ? payments : `${payments} · ${category}`}</span>
                </span>
                <span class="pr-end">
                  <span class="pr-amount">{formatMoney(row.netSpendingMinor, currency, language)}</span>
                  <ChangeChip current={BigInt(row.netSpendingMinor)} previous={previous.get(row.payeeID) ?? null} title={compared} />
                </span>
              </div>
            );
          }}
          empty={<p id="payees-no-match">{t("payees.noMatch")}</p>}
          placeholder={<p id="payees-detail-hint" class="hint">{t("payees.pick")}</p>}
          detailLabel={pickedName === null ? t("payees.listHeading") : t("payeeDetail.heading", { payee: pickedName })}
          detail={
            pickedID === null || pickedName === null ? (
              lookup.status === "error" ? <p class="error">{t("views.error")}</p> : <p role="status">{t("views.loading")}</p>
            ) : (
              <PayeeDetail
                client={client}
                currency={currency}
                payeeID={pickedID}
                payeeName={pickedName}
                about={pickedAbout}
                endingMonth={period.toMonth}
                theme={theme}
              />
            )
          }
        />
      )}
    </>
  );
}
