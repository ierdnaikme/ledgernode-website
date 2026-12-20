import type { EChartsOption } from "echarts";
import { useEffect, useMemo } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { Icon } from "../app/icons";
import { openRoute, route, routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatMoney, formatMonth, formatPercent } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { ReportClient } from "../reports/run";
import { Chart, type ChartClick, pickedBand, pickedBandID } from "./Chart";
import { FigureTiles, signedMoney } from "./Figures";
import { todayLocal } from "./filters";
import {
  type IncomeAndSpending,
  type IncomeSource,
  type IncomeSpendingFigures,
  type IncomeSpendingRow,
  incomeSpendingFigures,
  incomeSpendingRows,
  incomeSpendingWindow,
  loadIncomeAndSpending,
} from "./incomeSpendingData";
import { RouteLink } from "./DashboardView";
import { chartNumber, formatAxisMoney } from "./money";
import { defaultSpendingRange, type SpendingRange, spendingRangeOf, spendingRanges } from "./spendingData";
import { type ChartTheme, useChartTheme } from "./theme";
import { useAsync } from "./useAsync";

/** The chart's colours, shared with the legend above it and the month panel. */
function flowColours(theme: ChartTheme): { readonly income: string; readonly spending: string; readonly leftOver: string } {
  return { income: theme.palette[2] ?? theme.text, spending: theme.palette[1] ?? theme.text, leftOver: theme.palette[0] ?? theme.text };
}

/**
 * Diverging bars (income above zero, spending below) with the left-over amount as a violet line
 * (R25, P6). The bars' outer ends are rounded; today's month is "so far" and drawn lighter (RD12);
 * a soft band stands behind the picked month (R26).
 */
function incomeSpendingOption(
  data: IncomeAndSpending,
  soFar: string | null,
  picked: string | null,
  currency: string,
  theme: ChartTheme,
): EChartsOption {
  const axisText = { color: theme.muted };
  const incomeName = t("incomeSpending.income");
  const spendingName = t("incomeSpending.spending");
  const leftOverName = t("incomeSpending.leftOver");
  const colours = flowColours(theme);
  const bar = (color: string, radius: readonly number[], month: string | undefined, value: number) =>
    month === soFar ? { value, itemStyle: { color, opacity: 0.5, borderRadius: [...radius] } } : value;
  const highlight = picked === null ? null : pickedBand(data.months, picked, theme.accentSoft, 8);

  return {
    textStyle: { color: theme.text },
    grid: { left: 8, right: 16, top: 12, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      renderMode: "richText", // the HTML tooltip would write inline style="" markup, which the CSP forbids
      axisPointer: { type: "none" },
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const items = (Array.isArray(raw) ? raw : [raw]).filter((item) => item.seriesId !== pickedBandID);
        const month = items[0]?.name;
        if (typeof month !== "string") {
          return "";
        }
        const at = data.months.indexOf(month);
        if (at < 0) {
          return "";
        }
        const title = month === soFar ? t("spending.month.soFar", { month: formatMonth(month, language) }) : formatMonth(month, language);

        return [
          title,
          `${incomeName}: ${formatMoney(data.income[at] ?? 0, currency, language)}`,
          `${spendingName}: ${formatMoney(data.spending[at] ?? 0, currency, language)}`,
          `${leftOverName}: ${signedMoney(BigInt(data.net[at] ?? 0), currency)}`,
        ].join("\n");
      },
    },
    xAxis: [
      {
        type: "category",
        data: [...data.months],
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          ...axisText,
          formatter: (value: string) => (value === picked ? `{picked|${formatMonth(value, language)}}` : formatMonth(value, language)),
          rich: { picked: { color: theme.accent, fontWeight: 700 } },
        },
      },
      ...(highlight === null ? [] : [highlight.xAxis]),
    ],
    yAxis: [
      {
        type: "value",
        splitLine: { lineStyle: { color: theme.grid } },
        // Spending is drawn below zero, but both directions read as amounts.
        axisLabel: { ...axisText, formatter: (value: number) => formatAxisMoney(Math.abs(value), currency, language) },
      },
      ...(highlight === null ? [] : [highlight.yAxis]),
    ],
    series: [
      // The soft band behind the picked month (R26), under the bars.
      ...(highlight === null ? [] : [highlight.series]),
      {
        type: "bar",
        name: incomeName,
        stack: "flow",
        stackStrategy: "samesign",
        barMaxWidth: 40,
        itemStyle: { color: colours.income, borderRadius: [4, 4, 0, 0] },
        data: data.income.map((value, index) => bar(colours.income, [4, 4, 0, 0], data.months[index], chartNumber(value))),
      },
      {
        type: "bar",
        name: spendingName,
        stack: "flow",
        stackStrategy: "samesign",
        barMaxWidth: 40,
        itemStyle: { color: colours.spending, borderRadius: [0, 0, 4, 4] },
        // Spending sits below zero (negated) so income rises above and spending drops below on the same bar column.
        data: data.spending.map((value, index) => bar(colours.spending, [0, 0, 4, 4], data.months[index], -chartNumber(value))),
      },
      {
        type: "line",
        name: leftOverName,
        symbol: "circle",
        symbolSize: 7,
        lineStyle: { color: colours.leftOver, width: 2.5 },
        itemStyle: { color: theme.surface, borderColor: colours.leftOver, borderWidth: 2 },
        z: 3,
        data: data.net.map(chartNumber),
        markLine: {
          silent: true,
          symbol: "none",
          label: { show: false },
          lineStyle: { color: theme.muted, type: "solid", width: 1 },
          data: [{ yAxis: 0 }],
        },
      },
    ],
  };
}

function RangeSwitch({ range, month }: { readonly range: SpendingRange; readonly month: string | null }) {
  return (
    <div class="range-switch" role="group" aria-label={t("incomeSpending.rangeLabel")}>
      {spendingRanges.map((key) => (
        <button
          key={key}
          type="button"
          id={`income-spending-range-${key}`}
          class="range-option"
          aria-pressed={key === range}
          aria-label={t(`spending.rangeName.${key}`)}
          onClick={() => {
            openRoute(
              routeTo("income-spending", { ...(key === defaultSpendingRange ? {} : { range: key }), ...(month === null ? {} : { month }) }),
              { replace: true },
            );
          }}
        >
          {t(`spending.rangeShort.${key}`)}
        </button>
      ))}
    </div>
  );
}

function MonthPanel(props: {
  readonly row: IncomeSpendingRow;
  readonly sources: readonly IncomeSource[];
  readonly currency: string;
  readonly picked: boolean;
  readonly incomeColour: string;
  /** Step to the previous or next month of the range; null at either end. */
  readonly onPrevious: (() => void) | null;
  readonly onNext: (() => void) | null;
}) {
  const { row, sources, currency, picked, incomeColour, onPrevious, onNext } = props;
  const name = formatMonth(row.month, language);
  const money = (amount: bigint): string => formatMoney(amount, currency, language);
  // How the income split: the share spent (capped at all of it) and the share left over.
  const spentShare = row.incomeMinor > 0n ? Math.min(1, Number((row.spendingMinor * 10_000n) / row.incomeMinor) / 10_000) : null;

  return (
    <section
      class="spending-month is-month"
      id="income-spending-month"
      data-month={row.month}
      data-picked={picked ? "true" : "false"}
      aria-labelledby="income-spending-month-heading"
    >
      <div class="spending-month-head">
        <h3 id="income-spending-month-heading">{row.soFar ? t("spending.month.soFar", { month: name }) : name}</h3>
        {row.tag !== null && <span class={`is-tag is-tag-${row.tag}`}>{t(`incomeSpending.tag.${row.tag}`)}</span>}
        <button type="button" class="round-step" id="income-spending-month-prev" aria-label={t("dashboard.previousMonth")} title={t("dashboard.previousMonth")} disabled={onPrevious === null} onClick={() => onPrevious?.()}>
          <Icon name="chevron-left" size={15} />
        </button>
        <button type="button" class="round-step" id="income-spending-month-next" aria-label={t("dashboard.nextMonth")} title={t("dashboard.nextMonth")} disabled={onNext === null} onClick={() => onNext?.()}>
          <Icon name="chevron-right" size={15} />
        </button>
      </div>
      <dl class="is-month-summary">
        <div class="is-mini income">
          <dt>{t("incomeSpending.income")}</dt>
          <dd id="income-spending-month-income">{money(row.incomeMinor)}</dd>
        </div>
        <div class="is-mini spending">
          <dt>{t("incomeSpending.spending")}</dt>
          <dd id="income-spending-month-spending">{money(row.spendingMinor)}</dd>
        </div>
        <div class="is-mini left">
          <dt>{t("incomeSpending.leftOver")}</dt>
          <dd id="income-spending-month-leftover" class={row.leftOverMinor < 0n ? "neg" : undefined}>
            {signedMoney(row.leftOverMinor, currency)}
          </dd>
        </div>
      </dl>
      {row.leftOverShare !== null && spentShare !== null && (
        <div class="is-split">
          <p id="income-spending-month-share">
            {row.leftOverShare >= 0
              ? t("incomeSpending.month.split", { left: formatPercent(row.leftOverShare, language), spent: formatPercent(spentShare, language) })
              : t("incomeSpending.month.over", { percent: formatPercent(-row.leftOverShare, language) })}
          </p>
          <span class="is-split-bar" aria-hidden="true">
            <span class="spent" style={{ width: `${String(spentShare * 100)}%` }} />
            <span class="left" style={{ width: `${String((1 - spentShare) * 100)}%` }} />
          </span>
        </div>
      )}
      <h4 class="is-sources-heading">{t("incomeSpending.month.sources")}</h4>
      {sources.length === 0 ? (
        <p class="hint" id="income-spending-sources-empty">
          {t("incomeSpending.month.noIncome")}
        </p>
      ) : (
        <ul class="is-sources" id="income-spending-sources" aria-label={t("incomeSpending.month.sourcesLabel", { month: name })}>
          {sources.map((source) => (
            <li key={source.categoryId} data-category-id={source.categoryId}>
              <span class="share-dot" style={{ background: incomeColour }} aria-hidden="true" />
              <span class="sm-name">{source.name}</span>
              <span class="sm-amount">{formatMoney(source.amountMinor, currency, language)}</span>
            </li>
          ))}
        </ul>
      )}
      <RouteLink to={routeTo("flow")} id="income-spending-flow-link" class="dash-more">
        {t("incomeSpending.month.flow")}
      </RouteLink>
    </section>
  );
}

function MonthsTable(props: {
  readonly rows: readonly IncomeSpendingRow[];
  readonly figures: IncomeSpendingFigures;
  readonly currency: string;
  readonly picked: string | null;
  readonly onPickMonth: (month: string) => void;
}) {
  const { rows, figures, currency, picked, onPickMonth } = props;
  const money = (amount: bigint): string => formatMoney(amount, currency, language);

  return (
    <section class="card is-table-section" id="income-spending-table-section" aria-labelledby="income-spending-table-heading">
      <h3 id="income-spending-table-heading">{t("incomeSpending.table.heading")}</h3>
      <div class="table-wrap">
        <table class="is-table" id="income-spending-table">
          <thead>
            <tr>
              <th scope="col">{t("incomeSpending.table.month")}</th>
              <th scope="col" class="num">
                {t("incomeSpending.income")}
              </th>
              <th scope="col" class="num">
                {t("incomeSpending.spending")}
              </th>
              <th scope="col" class="num">
                {t("incomeSpending.leftOver")}
              </th>
              <th scope="col" class="is-share-col">
                {t("incomeSpending.table.share")}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.month} data-month={row.month} data-picked={row.month === picked ? "true" : undefined} data-tag={row.tag ?? undefined}>
                <th scope="row">
                  <button
                    type="button"
                    class="is-month-btn"
                    aria-pressed={row.month === picked}
                    onClick={() => onPickMonth(row.month)}
                  >
                    {formatMonth(row.month, language)}
                  </button>
                </th>
                <td class="num is-income">{money(row.incomeMinor)}</td>
                <td class="num">{money(row.spendingMinor)}</td>
                <td class={row.leftOverMinor < 0n ? "num is-left neg" : "num is-left"}>{signedMoney(row.leftOverMinor, currency)}</td>
                <td class="is-share">
                  <span class="is-share-cell">
                    <span class="is-share-bar" aria-hidden="true">
                      <span style={{ width: `${String(Math.max(0, Math.min(1, row.leftOverShare ?? 0)) * 100)}%` }} />
                    </span>
                    <span class="is-share-pct">{row.leftOverShare === null ? "—" : formatPercent(row.leftOverShare, language)}</span>
                    {row.soFar && <span class="is-tag is-tag-sofar">{t("spending.heat.soFar")}</span>}
                    {row.tag !== null && <span class={`is-tag is-tag-${row.tag}`}>{t(`incomeSpending.tag.${row.tag}`)}</span>}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr id="income-spending-table-total">
              <th scope="row">{t("incomeSpending.table.total", { count: String(rows.length) })}</th>
              <td class="num">{money(figures.incomeMinor)}</td>
              <td class="num">{money(figures.spendingMinor)}</td>
              <td class={figures.leftOverMinor < 0n ? "num neg" : "num"}>{signedMoney(figures.leftOverMinor, currency)}</td>
              <td class="is-share">{figures.leftOverShare === null ? "—" : t("incomeSpending.table.shareTotal", { percent: formatPercent(figures.leftOverShare, language) })}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

export function IncomeSpendingView({ client, currency }: { readonly client: ReportClient; readonly currency: string }) {
  const data = useAsync(() => loadIncomeAndSpending(client, currency), [client, currency]);
  const ready = data.status === "ready" ? data.value : null;
  const params = route.value.view === "income-spending" ? route.value.params : {};
  const head = (
    <ViewHead
      id="income-spending-heading"
      icon="trend"
      hue="green"
      actions={ready === null ? undefined : <RangeSwitch range={spendingRangeOf(params.range)} month={params.month ?? null} />}
    >
      {t("incomeSpending.heading")}
    </ViewHead>
  );

  return ready === null ? (
    <div class="view-stack" id="income-spending-view">
      <section class="card" aria-labelledby="income-spending-heading">
        {head}
        {data.status === "loading" && <p role="status">{t("views.loading")}</p>}
        {data.status === "error" && <p class="error">{t("views.error")}</p>}
        {data.status === "ready" && <p id="income-spending-empty">{t("incomeSpending.empty", { currency })}</p>}
      </section>
    </div>
  ) : (
    <IncomeSpendingBody data={ready} currency={currency} head={head} />
  );
}

function IncomeSpendingBody({ data, currency, head }: { readonly data: IncomeAndSpending; readonly currency: string; readonly head: preact.JSX.Element }) {
  const theme = useChartTheme();
  const today = todayLocal();
  const params = route.value.view === "income-spending" ? route.value.params : {};
  const range = spendingRangeOf(params.range);
  const window = useMemo(() => incomeSpendingWindow(data, range), [data, range]);
  const asked = params.month ?? null;
  const picked = asked !== null && window.months.includes(asked) ? asked : null;
  const figures = useMemo(() => incomeSpendingFigures(window, today), [window, today]);
  const rows = useMemo(() => incomeSpendingRows(window, figures), [window, figures]);
  const month = picked ?? window.months[window.months.length - 1] ?? null;
  const activeRow = rows.find((row) => row.month === month) ?? null;
  const option = useMemo(() => incomeSpendingOption(window, figures.soFar, picked, currency, theme), [window, figures.soFar, picked, currency, theme]);
  useEffect(() => {
    if (asked !== null && picked === null) {
      openRoute(routeTo("income-spending", range === defaultSpendingRange ? {} : { range }), { replace: true });
    }
  }, [asked, picked, range]);
  const pickMonth = (clicked: string): void => {
    if (window.months.includes(clicked)) {
      openRoute(routeTo("income-spending", { ...(range === defaultSpendingRange ? {} : { range }), month: clicked }));
    }
  };
  const money = (amount: bigint): string => formatMoney(amount, currency, language);
  const monthName = (value: string): string => formatMonth(value, language);
  const first = window.months[0] ?? "";
  const last = window.months[window.months.length - 1] ?? "";

  const at = month === null ? -1 : window.months.indexOf(month);
  const step = (delta: -1 | 1): (() => void) | null => {
    const next = window.months[at + delta];

    return at < 0 || next === undefined ? null : () => {
      pickMonth(next);
    };
  };
  const colours = flowColours(theme);
  const lowest = figures.lowest;
  const lowestShare = lowest === null ? null : (rows.find((row) => row.month === lowest.month)?.leftOverShare ?? null);

  return (
    <div class="view-stack" id="income-spending-view">
      <section class="card" aria-labelledby="income-spending-heading">
        {head}
        <p class="visually-hidden" id="income-spending-summary">
          {t("incomeSpending.total", {
            from: monthName(first),
            to: monthName(last),
            income: money(figures.incomeMinor),
            spending: money(figures.spendingMinor),
            net: signedMoney(figures.leftOverMinor, currency),
          })}
        </p>
        <FigureTiles
          id="income-spending-figures"
          figures={[
            {
              id: "income-spending-figure-income",
              label: t("incomeSpending.figure.income", { count: String(window.months.length) }),
              value: money(figures.incomeMinor),
              note: figures.soFar === null ? t("spending.figure.span", { from: monthName(first), to: monthName(last) }) : t("spending.figure.soFarNote", { month: monthName(figures.soFar) }),
            },
            {
              id: "income-spending-figure-spending",
              label: t("incomeSpending.spending"),
              value: money(figures.spendingMinor),
              note:
                figures.incomeMinor > 0n
                  ? t("incomeSpending.figure.ofIncome", { percent: formatPercent(Number((figures.spendingMinor * 10_000n) / figures.incomeMinor) / 10_000, language) })
                  : undefined,
            },
            {
              id: "income-spending-figure-leftover",
              label: t("incomeSpending.leftOver"),
              value: signedMoney(figures.leftOverMinor, currency),
              hue: figures.leftOverMinor < 0n ? "neg" : "ok",
              noteClass: figures.leftOverMinor < 0n ? "neg" : "pos",
              note:
                figures.leftOverShare === null
                  ? t("incomeSpending.figure.noIncome")
                  : t("incomeSpending.figure.ofIncome", { percent: formatPercent(figures.leftOverShare, language) }),
            },
            {
              id: "income-spending-figure-best",
              label: t("incomeSpending.figure.best"),
              value: figures.best === null ? "—" : signedMoney(figures.best.netMinor, currency),
              note:
                figures.best === null
                  ? undefined
                  : lowest === null || lowest.month === figures.best.month
                    ? monthName(figures.best.month)
                    : t("incomeSpending.figure.bestNote", {
                        month: monthName(figures.best.month),
                        lowest: monthName(lowest.month),
                        amount: lowestShare === null ? signedMoney(lowest.netMinor, currency) : formatPercent(lowestShare, language),
                      }),
            },
          ]}
        />
        <div class="income-spending-body">
          <div class="spending-chart-box">
            <div class="is-legend" aria-hidden="true">
              <span>
                <span class="is-key" style={{ background: colours.income }} />
                {t("incomeSpending.legend.income")}
              </span>
              <span>
                <span class="is-key" style={{ background: colours.spending }} />
                {t("incomeSpending.legend.spending")}
              </span>
              <span>
                <span class="is-key line" style={{ background: colours.leftOver }} />
                {t("incomeSpending.leftOver")}
              </span>
            </div>
            <Chart
              id="income-spending-chart"
              option={option}
              label={t("incomeSpending.chartLabel", { currency, from: monthName(first), to: monthName(last) })}
              onClick={(click: ChartClick) => {
                if (typeof click.name === "string") {
                  pickMonth(click.name);
                }
              }}
            />
            <p class="chart-caption" id="income-spending-caption">
              {t("incomeSpending.caption")}
            </p>
          </div>
          {activeRow !== null && (
            <MonthPanel
              row={activeRow}
              sources={window.incomeSources[activeRow.month] ?? []}
              currency={currency}
              picked={picked !== null}
              incomeColour={colours.income}
              onPrevious={step(-1)}
              onNext={step(1)}
            />
          )}
        </div>
      </section>
      <MonthsTable rows={rows} figures={figures} currency={currency} picked={picked} onPickMonth={pickMonth} />
    </div>
  );
}
