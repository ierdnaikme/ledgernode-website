import type { EChartsOption } from "echarts";
import { useEffect, useMemo, useState } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { openRoute, route, routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatDate, formatMoney, formatMonth, formatPercent } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { ReportClient } from "../reports/run";
import { Chart, type ChartClick } from "./Chart";
import {
  type CategoryBreakdown,
  type CategoryCompare,
  type CategoryComparison,
  type CategoryMonthBar,
  categoryCompares,
  isCategoryCompare,
  loadCategoryBreakdown,
  loadCategoryComparison,
  loadCategoryDetail,
  loadCategoryName,
} from "./categoriesData";
import { compareTransactions, defaultTransactionSort, firstTransactionDirection, type TransactionSortKey } from "./categoriesSort";
import { Icon } from "../app/icons";
import { addDays } from "../quick/words";
import { RouteLink } from "./DashboardView";
import { ChangeChip, changeOf, changeText, FigureTiles, signedMoney } from "./Figures";
import { addFilter, clearAll, todayLocal, toggleType } from "./filters";
import { ListDetail } from "./ListDetail";
import { chartNumber, formatAxisMoney, formatWholeMoney } from "./money";
import { paymentsText } from "./payeesData";
import { activeKey, loadPeriodChoices, type Period, periodLabel, resolvePeriod } from "./period";
import { PeriodPicker } from "./PeriodPicker";
import { RefundsLine } from "./RefundsLine";
import { SortHeader, useSort } from "./sort";
import { type ChartTheme, categoryColour, useChartTheme } from "./theme";
import { useAsync } from "./useAsync";
import { YearOverYear } from "./YearOverYear";

interface TreeNode {
  readonly name: string;
  readonly value: number;
  readonly categoryID: string;
  readonly amountText: string;
  readonly itemStyle: { readonly color: string; readonly borderColor?: string; readonly borderWidth?: number };
}

function isTreeNode(data: unknown): data is TreeNode {
  return typeof data === "object" && data !== null && "categoryID" in data && typeof data.categoryID === "string";
}

function treemapOption(data: CategoryBreakdown, pickedID: string | null, currency: string, theme: ChartTheme): EChartsOption {
  // A treemap cannot draw a negative or empty area; those categories are listed under it instead.
  const nodes: TreeNode[] = data.rows
    .filter((row) => BigInt(row.netSpendingMinor) > 0n)
    .map((row) => ({
      name: row.name,
      value: chartNumber(row.netSpendingMinor),
      categoryID: row.categoryID,
      amountText: formatMoney(row.netSpendingMinor, currency, language),
      itemStyle: {
        color: categoryColour(row.categoryID, data.colourOrder, theme),
        ...(row.categoryID === pickedID ? { borderColor: theme.text, borderWidth: 3 } : {}),
      },
    }));

  return {
    textStyle: { color: theme.text },
    tooltip: {
      renderMode: "richText", // the HTML tooltip would write inline style="" markup, which the CSP forbids
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const params = Array.isArray(raw) ? raw[0] : raw;

        return isTreeNode(params?.data) ? `${params.data.name}\n${params.data.amountText}` : "";
      },
    },
    series: [
      {
        type: "treemap",
        roam: false,
        nodeClick: false, // a click selects the category in the page; it does not zoom the treemap
        breadcrumb: { show: false },
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        squareRatio: 1,
        // Name over amount in each rounded tile (P7); ECharts keeps a treemap label in the tile's top
        // left corner. The surface colour reads on the chart colours in both schemes.
        label: {
          show: true,
          padding: [4, 4],
          formatter: (params) => (isTreeNode(params.data) ? `{name|${params.data.name}}\n{amount|${params.data.amountText}}` : params.name),
          rich: {
            name: { color: theme.surface, fontWeight: 650, fontSize: 13, lineHeight: 18 },
            amount: { color: theme.surface, fontSize: 12, lineHeight: 16 },
          },
        },
        itemStyle: { borderColor: theme.surface, borderWidth: 0, gapWidth: 4, borderRadius: 8 },
        data: nodes,
      },
    ],
  };
}

function comparisonTitle(comparison: CategoryComparison | null): string | undefined {
  if (comparison === null) {
    return undefined;
  }
  if (comparison.mode === "average") {
    return comparison.averageMonths === 0 ? undefined : t("categories.compareTitle.average", { count: String(comparison.averageMonths) });
  }
  if (comparison.fromMonth === null || comparison.toMonth === null) {
    return undefined;
  }
  const period =
    comparison.fromMonth === comparison.toMonth
      ? formatMonth(comparison.fromMonth, language)
      : t("period.range", { from: formatMonth(comparison.fromMonth, language), to: formatMonth(comparison.toMonth, language) });

  return t("categories.compareTitle.period", { period });
}

/** The baseline in a few words: "Sep 2025", "Aug 2026", "Jan 2025 to Mar 2025", or "your average month". */
function baselineLabel(comparison: CategoryComparison | null): string | null {
  if (comparison === null) {
    return null;
  }
  if (comparison.mode === "average") {
    return comparison.averageMonths === 0 ? null : t("categories.baseline.average");
  }
  if (comparison.fromMonth === null || comparison.toMonth === null) {
    return null;
  }

  return comparison.fromMonth === comparison.toMonth
    ? formatMonth(comparison.fromMonth, language)
    : t("period.range", { from: formatMonth(comparison.fromMonth, language), to: formatMonth(comparison.toMonth, language) });
}

/** The insight strip: the period's total, and how it differs from the baseline when there is one. */
function insightText(totalMinor: bigint, period: string, comparison: CategoryComparison | null, currency: string): string {
  const amount = formatMoney(totalMinor, currency, language);
  const baseline = baselineLabel(comparison);
  if (comparison === null || baseline === null) {
    return t("categories.insight.plain", { amount, period });
  }
  const baselineMinor = [...comparison.amounts.values()].reduce((sum, value) => sum + value, 0n);
  const difference = totalMinor - baselineMinor;
  if (difference === 0n) {
    return comparison.mode === "average" ? t("categories.insight.sameAverage", { amount, period }) : t("categories.insight.same", { amount, period, baseline });
  }
  const diff = formatMoney(difference < 0n ? -difference : difference, currency, language);

  if (comparison.mode === "average") {
    return t(difference > 0n ? "categories.insight.moreAverage" : "categories.insight.lessAverage", { amount, period, diff });
  }

  return t(difference > 0n ? "categories.insight.more" : "categories.insight.less", { amount, period, diff, baseline });
}

export function CategoriesView({ client, currency }: { readonly client: ReportClient; readonly currency: string }) {
  const choices = useAsync(() => loadPeriodChoices(client, currency), [client, currency]);
  const ready = choices.status === "ready" ? choices.value : null;
  const [compare, setCompare] = useState<CategoryCompare>("lastYear");

  const compareSelect = (
    <div class="field categories-compare inline">
      <label for="categories-compare">{t("categories.compare")}</label>
      <select
        id="categories-compare"
        value={compare}
        onChange={(event) => {
          const value = event.currentTarget.value;
          if (isCategoryCompare(value)) {
            setCompare(value);
          }
        }}
      >
        {categoryCompares.map((key) => (
          <option key={key} value={key}>
            {t(`categories.compare.${key}`)}
          </option>
        ))}
      </select>
    </div>
  );
  const head = (
    <ViewHead
      id="categories-heading"
      icon="treemap"
      hue="amber"
      actions={
        ready === null ? undefined : (
          <>
            <PeriodPicker choices={ready} currency={currency} inline />
            {compareSelect}
          </>
        )
      }
    >
      {t("categories.heading")}
    </ViewHead>
  );

  return (
    <div class="view-stack" id="categories-view">
      {ready === null ? (
        <section class="card" aria-labelledby="categories-heading">
          {head}
          {choices.status === "loading" && <p role="status">{t("views.loading")}</p>}
          {choices.status === "error" && <p class="error">{t("views.error")}</p>}
          {choices.status === "ready" && <p id="categories-empty">{t("categories.noData", { currency })}</p>}
        </section>
      ) : (
        <CategoriesBody client={client} currency={currency} period={resolvePeriod(ready, activeKey(ready, currency))} compare={compare} head={head} />
      )}
    </div>
  );
}

function CategoriesBody({
  client,
  currency,
  period,
  compare,
  head,
}: {
  readonly client: ReportClient;
  readonly currency: string;
  readonly period: Period;
  readonly compare: CategoryCompare;
  readonly head: preact.JSX.Element;
}) {
  const { startDate, endDateExclusive, key, fromMonth, toMonth } = period;
  const today = todayLocal();
  const data = useAsync(
    async () => {
      const [breakdown, comparison] = await Promise.all([
        loadCategoryBreakdown(client, currency, { startDate, endDateExclusive }),
        loadCategoryComparison(client, currency, { key, startDate, endDateExclusive, fromMonth, toMonth }, compare, today),
      ]);

      return { breakdown, comparison };
    },
    [client, currency, key, startDate, endDateExclusive, fromMonth, toMonth, compare, today],
  );
  const theme = useChartTheme();
  const ready = data.status === "ready" ? data.value.breakdown : null;
  const comparison = data.status === "ready" ? data.value.comparison : null;
  // The picked category comes from the address (RD5, trap T7), so an ingest or period change keeps it.
  const pickedID = route.value.view === "categories" ? (route.value.params.category ?? null) : null;
  const listed = ready?.rows.find((row) => row.categoryID === pickedID) ?? null;
  const lookup = useAsync(
    async () => (pickedID === null || listed !== null ? null : loadCategoryName(client, pickedID)),
    [client, pickedID, listed === null],
  );
  const unknown = pickedID !== null && listed === null && lookup.status === "ready" && lookup.value === null;
  useEffect(() => {
    if (unknown) {
      openRoute(routeTo("categories"), { replace: true });
    }
  }, [unknown]);
  const option = useMemo(() => (ready === null ? null : treemapOption(ready, pickedID, currency, theme)), [ready, pickedID, currency, theme]);
  const label = periodLabel(period);
  const select = (id: string): void => {
    openRoute(routeTo("categories", { category: id }));
  };
  // The year-over-year table, in its own card under the page (P7).
  const yoy = (
    <div class="card yoy-card">
      <YearOverYear client={client} currency={currency} period={period} selectedID={pickedID} onSelect={(id) => select(id)} />
    </div>
  );

  if (data.status === "loading" || data.status === "error") {
    return (
      <section class="card" aria-labelledby="categories-heading">
        {head}
        {data.status === "loading" ? <p role="status">{t("views.loading")}</p> : <p class="error">{t("views.error")}</p>}
      </section>
    );
  }
  const pickedName = listed?.name ?? (lookup.status === "ready" ? lookup.value : null);

  if (ready === null || option === null) {
    return (
      <>
        <section class="card" aria-labelledby="categories-heading">
          {head}
          <p id="categories-empty">{t("categories.empty", { currency, period: label })}</p>
          {pickedID !== null && pickedName !== null && (
            <div id="categories-detail" class="ld-detail-card">
              <CategoryTransactions
                client={client}
                currency={currency}
                period={period}
                categoryID={pickedID}
                name={pickedName}
                periodTotalMinor={0}
                comparison={comparison}
                colour={theme.palette[0] ?? theme.text}
                theme={theme}
              />
            </div>
          )}
        </section>
        {compare === "lastYear" && period.key.startsWith("month:") && yoy}
      </>
    );
  }

  const hidden = ready.rows.filter((row) => BigInt(row.netSpendingMinor) <= 0n);
  const rows = ready.rows.map((row) => ({ ...row, id: row.categoryID }));
  const chipTitle = comparisonTitle(comparison);
  const baseline = baselineLabel(comparison);
  const largest = ready.rows.reduce((max, row) => (BigInt(row.netSpendingMinor) > max ? BigInt(row.netSpendingMinor) : max), 0n);

  return (
    <>
      <section class="card" aria-labelledby="categories-heading">
        {head}
        <p class="summary" id="categories-summary">
          {insightText(BigInt(ready.totalMinor), label, comparison, currency)}
        </p>
        {hidden.length < ready.rows.length && (
          <Chart
            id="categories-chart"
            option={option}
            label={t("categories.chartLabel", { currency, period: label })}
            onClick={(params: ChartClick) => {
              if (isTreeNode(params.data)) {
                select(params.data.categoryID);
              }
            }}
          />
        )}
        <RefundsLine
          id="categories-refunds"
          message="categories.refunds"
          rows={hidden.map((row) => ({ name: row.name, amountMinor: row.netSpendingMinor }))}
          currency={currency}
        />
        <ListDetail
          id="categories"
          label={t("categories.listHeading")}
          rows={rows}
          picked={pickedID}
          onPick={select}
          listHeader={
            <div class="cl-head">
              <span>{t("categories.list.category")}</span>
              <span>{baseline === null ? t("categories.amount") : t("categories.list.against", { baseline })}</span>
            </div>
          }
          listFooter={
            <>
              <span class="cl-foot-label">{t("categories.detailTotal")}</span>
              <span class="cl-foot-total" id="categories-list-total">
                {formatMoney(ready.totalMinor, currency, language)}
              </span>
            </>
          }
          renderRow={(row) => {
            const colour = categoryColour(row.categoryID, ready.colourOrder, theme);
            const amount = BigInt(row.netSpendingMinor);
            const width = largest > 0n && amount > 0n ? Number((amount * 1000n) / largest) / 10 : 0;

            return (
              <div class="category-row" data-category-id={row.categoryID}>
                <span class="share-dot" style={{ background: colour }} aria-hidden="true" />
                <span class="cr-main">
                  <span class="cr-name">{row.name}</span>
                  <span class="cr-bar" aria-hidden="true">
                    <span style={{ width: `${String(width)}%`, background: colour }} />
                  </span>
                </span>
                <span class="pr-end">
                  <span class="pr-amount">{formatMoney(row.netSpendingMinor, currency, language)}</span>
                  <ChangeChip current={amount} previous={comparison?.amounts.get(row.categoryID) ?? null} {...(chipTitle === undefined ? {} : { title: chipTitle })} />
                </span>
              </div>
            );
          }}
          placeholder={<p id="categories-detail-hint" class="hint">{t("categories.pick")}</p>}
          detailLabel={pickedName === null ? t("categories.listHeading") : t("categories.detailHeading", { category: pickedName, period: label })}
          detail={
            pickedID === null || pickedName === null ? (
              lookup.status === "error" ? <p class="error">{t("views.error")}</p> : <p role="status">{t("views.loading")}</p>
            ) : (
              <CategoryTransactions
                client={client}
                currency={currency}
                period={period}
                categoryID={pickedID}
                name={pickedName}
                periodTotalMinor={ready.totalMinor}
                comparison={comparison}
                colour={categoryColour(pickedID, ready.colourOrder, theme)}
                theme={theme}
              />
            )
          }
        />
      </section>
      {compare === "lastYear" && yoy}
    </>
  );
}

/**
 * Twelve monthly bars for one category (R28, P7): soft tinted bars with the latest at full colour,
 * each month's amount above its bar, and the average month as a dashed line.
 */
function categoryBarsOption(
  months: readonly CategoryMonthBar[],
  soFar: string | null,
  averageMinor: bigint | null,
  colour: string,
  currency: string,
  theme: ChartTheme,
): EChartsOption {
  const axisText = { color: theme.muted };
  const lastIndex = months.length - 1;

  return {
    textStyle: { color: theme.text },
    grid: { left: 4, right: 4, top: 22, bottom: 4, containLabel: true },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "none" },
      renderMode: "richText", // CSP forbids inline style="" in HTML tooltips
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const item = Array.isArray(raw) ? raw[0] : raw;
        const month = item?.name;
        if (typeof month !== "string" || typeof item?.value !== "number") {
          return "";
        }
        const label = month === soFar ? t("spending.month.soFar", { month: formatMonth(month, language) }) : formatMonth(month, language);

        return `${label}\n${formatMoney(item.value, currency, language)}`;
      },
    },
    xAxis: {
      type: "category",
      data: months.map((bar) => bar.month),
      axisLine: { lineStyle: { color: theme.grid } },
      axisTick: { show: false },
      axisLabel: { ...axisText, formatter: (value: string) => formatMonth(value, language) },
    },
    yAxis: {
      type: "value",
      show: false,
      axisLabel: { ...axisText, formatter: (value: number) => formatAxisMoney(value, currency, language) },
    },
    series: [
      {
        type: "bar",
        barMaxWidth: 36,
        itemStyle: { color: colour, borderRadius: [4, 4, 0, 0] },
        label: {
          show: true,
          position: "top",
          color: theme.muted,
          fontSize: 10,
          fontWeight: 600,
          formatter: (params) => (typeof params.value === "number" && params.value !== 0 ? formatWholeMoney(params.value, currency, language) : ""),
        },
        data: months.map((bar, index) => ({
          value: chartNumber(bar.amountMinor),
          itemStyle: {
            color: colour,
            opacity: bar.month === soFar ? 0.55 : index === lastIndex ? 1 : 0.38,
          },
        })),
        // The average month as a dashed line.
        ...(averageMinor === null
          ? {}
          : {
              markLine: {
                silent: true,
                symbol: "none",
                label: { show: false },
                lineStyle: { color: theme.muted, type: "dashed" as const, width: 1.5 },
                data: [{ yAxis: chartNumber(averageMinor) }],
              },
            }),
      },
    ],
  };
}

function CategoryTransactions(props: {
  readonly client: ReportClient;
  readonly currency: string;
  readonly period: Period;
  readonly categoryID: string;
  readonly name: string;
  readonly periodTotalMinor: number | bigint;
  readonly comparison: CategoryComparison | null;
  readonly colour: string;
  readonly theme: ChartTheme;
}) {
  const { client, currency, period, categoryID, name, periodTotalMinor, comparison, colour, theme } = props;
  const { startDate, endDateExclusive, key, fromMonth, toMonth } = period;
  const today = todayLocal();
  const sort = useSort<TransactionSortKey>(
    defaultTransactionSort,
    `${currency}|${startDate}|${endDateExclusive}`,
    firstTransactionDirection,
  );
  const loaded = useAsync(
    () => loadCategoryDetail(client, currency, { key, startDate, endDateExclusive, fromMonth, toMonth }, categoryID, periodTotalMinor, today),
    [client, currency, key, startDate, endDateExclusive, fromMonth, toMonth, categoryID, periodTotalMinor, today],
  );
  const soFar = today.slice(0, 7);
  const barsOption = useMemo(
    () => (loaded.status === "ready" ? categoryBarsOption(loaded.value.months, soFar, loaded.value.averageMinor, colour, currency, theme) : null),
    [loaded, soFar, colour, currency, theme],
  );

  if (loaded.status === "loading") {
    return <p role="status">{t("views.loading")}</p>;
  }
  if (loaded.status === "error" || barsOption === null) {
    return <p class="error">{t("views.error")}</p>;
  }

  const detail = loaded.value;
  const sorted = [...detail.transactions].sort(compareTransactions(sort.state, language));
  const label = periodLabel(period);
  const money = (amount: number | bigint): string => formatMoney(amount, currency, language);
  const firstBar = detail.months[0]?.month ?? toMonth;
  const maxPayee = detail.payees.reduce((best, row) => (row.amountMinor > best ? row.amountMinor : best), 0n);
  const payments = paymentsText(detail.transactionCount, language);
  // The comparison's figures: the same category in the baseline, and the change from it.
  const baseline = baselineLabel(comparison);
  const average = comparison?.mode === "average";
  const baselineMinor = comparison === null || baseline === null ? null : (comparison.amounts.get(categoryID) ?? 0n);
  const change = baselineMinor === null ? null : changeOf(detail.periodMinor, baselineMinor);
  const showCategory = (): void => {
    clearAll();
    addFilter({ field: "category", op: "oneOf", values: [categoryID], labels: [name] });
    addFilter({ field: "date", op: "between", values: [startDate, addDays(endDateExclusive, -1)] });
    addFilter({ field: "currency", op: "is", values: [currency] });
  };

  return (
    <section id="category-detail" class="category-detail" aria-labelledby="category-detail-heading">
      <div class="cd-head">
        <span class="cd-swatch" style={{ background: colour }} aria-hidden="true" />
        <div class="cd-title">
          <h3 id="category-detail-heading">{name}</h3>
          <p class="cd-about" id="category-detail-about">
            {detail.share === null ? payments : t("categories.detail.about", { share: formatPercent(detail.share, language), period: label, payments })}
          </p>
        </div>
        <RouteLink to={routeTo("transactions")} id="category-detail-see" class="cd-see" before={showCategory}>
          {t("categories.detail.see")}
          <Icon name="arrow-right" size={16} />
        </RouteLink>
      </div>
      <FigureTiles
        id="category-detail-figures"
        figures={[
          {
            id: "category-detail-period",
            label,
            value: money(detail.periodMinor),
            note: payments,
          },
          {
            id: "category-detail-baseline",
            label: average ? t("categories.detail.average") : (baseline ?? t("categories.detail.baseline")),
            value: baselineMinor === null ? "—" : money(baselineMinor),
            note: average && comparison !== null ? t("spending.figure.wholeMonths", { count: String(comparison.averageMonths) }) : undefined,
          },
          {
            id: "category-detail-change",
            label: t("categories.detail.change"),
            value: baselineMinor === null ? "—" : signedMoney(detail.periodMinor - baselineMinor, currency),
            valueClass: change?.kind === "up" ? "warn" : change?.kind === "down" ? "pos" : undefined,
            note: change === null ? undefined : changeText(change),
          },
          average
            ? {
                id: "category-detail-twelve",
                label: t("categories.detail.twelveMonths"),
                value: money(detail.twelveMonthsMinor),
                note: t("period.range", { from: formatMonth(firstBar, language), to: formatMonth(toMonth, language) }),
              }
            : {
                id: "category-detail-average",
                label: t("categories.detail.average"),
                value: detail.averageMinor === null ? "—" : money(detail.averageMinor),
                note: t("spending.figure.wholeMonths", { count: String(detail.averageMonths) }),
              },
        ]}
      />
      <div class="cd-bars">
        <div class="cd-bars-head">
          <span>
            {t("categories.detail.each", { from: formatMonth(firstBar, language), to: formatMonth(toMonth, language), total: money(detail.twelveMonthsMinor) })}
          </span>
          {detail.averageMinor !== null && (
            <span class="cd-avg-key">
              <span class="cd-dash" aria-hidden="true" />
              {t("categories.detail.averageKey", { amount: money(detail.averageMinor) })}
            </span>
          )}
        </div>
        <Chart
          id="category-detail-bars"
          option={barsOption}
          label={t("categories.detail.barsLabel", {
            category: name,
            currency,
            from: formatMonth(firstBar, language),
            to: formatMonth(toMonth, language),
          })}
        />
      </div>
      <div class="cd-payees">
        <h4 id="category-detail-payees-heading">{t("categories.detail.payees")}</h4>
        {detail.payees.length === 0 ? (
          <p class="hint" id="category-detail-payees-empty">
            {t("categories.detail.noPayees")}
          </p>
        ) : (
          <ul class="cd-payee-list" id="category-detail-payees" aria-labelledby="category-detail-payees-heading">
            {detail.payees.map((row) => {
              const width = maxPayee > 0n && row.amountMinor > 0n ? `${String(Math.min(100, (Number(row.amountMinor) / Number(maxPayee)) * 100))}%` : "0%";
              const payeeLabel = row.name ?? t("categories.noPayee");
              const share = detail.periodMinor > 0n && row.amountMinor > 0n ? Number((row.amountMinor * 10_000n) / detail.periodMinor) / 10_000 : null;

              return (
                <li key={row.payeeID ?? "__none__"} data-payee-id={row.payeeID ?? undefined} title={paymentsText(row.transactionCount, language)}>
                  <span class="cd-payee-name">
                    {row.payeeID !== null ? (
                      <RouteLink to={routeTo("payees", { payee: row.payeeID })} class="cd-payee-link">
                        {payeeLabel}
                      </RouteLink>
                    ) : (
                      payeeLabel
                    )}
                  </span>
                  <span class="cd-payee-track" aria-hidden="true">
                    <span class="cd-payee-bar" style={{ width, background: colour }} />
                  </span>
                  <span class="sm-amount">{money(row.amountMinor)}</span>
                  <span class="cd-payee-share">{share === null ? "" : formatPercent(share, language)}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div class="table-wrap">
        <table id="category-detail-transactions" class="cd-table">
          <caption>{t("categories.detail.transactions", { period: label })}</caption>
          <thead>
            <tr>
              <SortHeader column="date" label={t("categories.date")} action={t("categories.sortDate")} sort={sort} />
              <SortHeader column="payee" label={t("categories.payee")} action={t("categories.sortPayee")} sort={sort} />
              <SortHeader
                column="amount"
                label={t("categories.amount")}
                action={t("categories.sortAmount")}
                sort={sort}
                class="number"
              />
              <SortHeader column="note" label={t("categories.note")} action={t("categories.sortNote")} sort={sort} />
            </tr>
          </thead>
          <tbody>
            {sorted.map((row) => (
              <tr key={row.transactionID}>
                <td class="nowrap cd-date">{formatDate(row.date, language)}</td>
                <td class="cd-payee-cell">{row.payeeName ?? t("categories.noPayee")}</td>
                <td class="number nowrap cd-amount">{formatMoney(row.amountMinor, currency, language)}</td>
                <td>{row.note ?? ""}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                {t("categories.detailTotal")}
              </th>
              <td class="number" id="categories-detail-total">
                {formatMoney(detail.periodMinor, currency, language)}
              </td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
