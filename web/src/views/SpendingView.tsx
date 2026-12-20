import type { EChartsOption } from "echarts";
import { useEffect, useMemo, useState } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { openRoute, route, routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatMoney, formatMonth } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { ReportClient } from "../reports/run";
import { Chart, type ChartClick, pickedBand, pickedBandID } from "./Chart";
import { FigureTiles } from "./Figures";
import { todayLocal } from "./filters";
import { HeatTable } from "./HeatTable";
import { chartNumber, formatAxisMoney, formatCompactMoney } from "./money";
import { SpendingMonth } from "./SpendingMonth";
import {
  defaultSpendingRange,
  heatTableData,
  loadMonthlySpending,
  monthBreakdown,
  type MonthlySpending,
  rangeWindow,
  type SpendingRange,
  spendingFigures,
  spendingRangeOf,
  spendingRanges,
} from "./spendingData";
import { type ChartTheme, categoryColour, useChartTheme } from "./theme";
import { useAsync } from "./useAsync";

/**
 * The stacked bars of the shown categories (a hidden category's series is left out, RD8). Each month's
 * top segment has rounded corners and its total above it; the month in progress is drawn lighter
 * (RD12), and a soft band stands behind the picked month.
 */
function spendingOption(data: MonthlySpending, shown: readonly string[], colourOf: (id: string) => string, soFar: string | null, picked: string | null, currency: string, theme: ChartTheme): EChartsOption {
  const axisText = { color: theme.muted };
  const series = data.series.filter((entry) => shown.includes(entry.categoryId));
  // Per month: the shown total, and the last series with a positive value (the top of the stack).
  const totals = data.months.map((_, index) => series.reduce((sum, entry) => sum + chartNumber(entry.values[index] ?? 0), 0));
  // A refund month stacks down from 0, so the label sits on the top of the positive stack.
  const heights = data.months.map((_, index) => series.reduce((sum, entry) => sum + Math.max(0, chartNumber(entry.values[index] ?? 0)), 0));
  const tops = data.months.map((_, index) => {
    for (let at = series.length - 1; at >= 0; at--) {
      if (chartNumber(series[at]?.values[index] ?? 0) > 0) {
        return at;
      }
    }

    return -1;
  });
  const highlight = picked === null ? null : pickedBand(data.months, picked, theme.accentSoft, [8, 8, 0, 0]);

  return {
    textStyle: { color: theme.text },
    grid: { left: 8, right: 16, top: 28, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      renderMode: "richText", // the HTML tooltip would write inline style="" markup, which the CSP forbids
      axisPointer: { type: "none" },
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const items = (Array.isArray(raw) ? raw : [raw]).filter((item) => item.seriesId !== "spending-total" && item.seriesId !== pickedBandID);
        const month = items[0]?.name;
        if (typeof month !== "string") {
          return "";
        }
        const lines = items
          .filter((item) => typeof item.value === "number" && item.value !== 0)
          .map((item) => `${item.seriesName ?? ""}: ${formatMoney(item.value as number, currency, language)}`);
        const title = month === soFar ? t("spending.month.soFar", { month: formatMonth(month, language) }) : formatMonth(month, language);

        return [title, ...lines].join("\n");
      },
    },
    xAxis: [
      {
        type: "category",
        data: [...data.months],
        axisLine: { lineStyle: { color: theme.grid } },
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
        axisLabel: { ...axisText, formatter: (value: number) => formatAxisMoney(value, currency, language) },
      },
      ...(highlight === null ? [] : [highlight.yAxis]),
    ],
    series: [
      // The soft band behind the picked month, under the bars.
      ...(highlight === null ? [] : [highlight.series]),
      ...series.map((entry, at) => {
        const color = colourOf(entry.categoryId);

        return {
          type: "bar" as const,
          name: entry.name,
          stack: "spending",
          barMaxWidth: 40,
          // Positive values stack up from 0 and negative ones (a refund month) stack down from 0.
          stackStrategy: "samesign" as const,
          itemStyle: { color, borderColor: theme.surface, borderWidth: 0.5 },
          // No emphasis focus: a click rebuilds the option, and a rebuild during the series blur
          // leaves the other categories faded after the mouse leaves.
          data: entry.values.map((value, index) => {
            const month = data.months[index];
            const top = tops[index] === at;
            const lighter = month === soFar;

            return top || lighter
              ? { value: chartNumber(value), itemStyle: { color, opacity: lighter ? 0.5 : 1, borderRadius: top ? [4, 4, 0, 0] : 0 } }
              : chartNumber(value);
          }),
        };
      }),
      // The month's total above its bar: an invisible line through the stack tops, labelled.
      {
        type: "line" as const,
        id: "spending-total",
        name: "",
        silent: true,
        // Labels are drawn at symbols, so the symbol is kept but invisible.
        symbol: "circle",
        symbolSize: 1,
        showSymbol: true,
        itemStyle: { color: "transparent", borderWidth: 0 },
        lineStyle: { width: 0, color: "transparent" },
        tooltip: { show: false },
        data: heights,
        label: {
          show: true,
          position: "top" as const,
          distance: 6,
          fontSize: 11,
          fontWeight: 600,
          color: theme.muted,
          formatter: (params: { readonly dataIndex: number }) => {
            const total = totals[params.dataIndex] ?? 0;
            if (total <= 0) {
              return "";
            }
            const text = formatCompactMoney(total, currency, language);

            return data.months[params.dataIndex] === picked ? `{picked|${text}}` : text;
          },
          rich: { picked: { color: theme.accent, fontWeight: 700, fontSize: 11 } },
        },
      },
    ],
  };
}

function RangeSwitch({ range, month }: { readonly range: SpendingRange; readonly month: string | null }) {
  return (
    <div class="range-switch" role="group" aria-label={t("spending.rangeLabel")}>
      {spendingRanges.map((key) => (
        <button
          key={key}
          type="button"
          id={`spending-range-${key}`}
          class="range-option"
          aria-pressed={key === range}
          aria-label={t(`spending.rangeName.${key}`)}
          onClick={() => {
            // Moving between ranges replaces the history entry (RD1); a picked month outside the new
            // range is dropped by the view.
            openRoute(routeTo("spending", { ...(key === defaultSpendingRange ? {} : { range: key }), ...(month === null ? {} : { month }) }), { replace: true });
          }}
        >
          {t(`spending.rangeShort.${key}`)}
        </button>
      ))}
    </div>
  );
}

export function SpendingView({ client, currency }: { readonly client: ReportClient; readonly currency: string }) {
  const data = useAsync(() => loadMonthlySpending(client, currency), [client, currency]);
  const ready = data.status === "ready" ? data.value : null;
  const params = route.value.view === "spending" ? route.value.params : {};
  const head = (
    <ViewHead
      id="spending-heading"
      icon="bars"
      hue="rose"
      actions={ready === null ? undefined : <RangeSwitch range={spendingRangeOf(params.range)} month={params.month ?? null} />}
    >
      {t("spending.heading")}
    </ViewHead>
  );

  return ready === null ? (
    <div class="view-stack" id="spending-view">
      <section class="card" aria-labelledby="spending-heading">
        {head}
        {data.status === "loading" && <p role="status">{t("views.loading")}</p>}
        {data.status === "error" && <p class="error">{t("views.error")}</p>}
        {data.status === "ready" && <p id="spending-empty">{t("spending.empty", { currency })}</p>}
      </section>
    </div>
  ) : (
    <SpendingBody data={ready} currency={currency} head={head} />
  );
}

function SpendingBody({ data, currency, head }: { readonly data: MonthlySpending; readonly currency: string; readonly head: preact.JSX.Element }) {
  const theme = useChartTheme();
  const today = todayLocal();
  // The range and the picked month come from the address (T7), so an ingest keeps them.
  const params = route.value.view === "spending" ? route.value.params : {};
  const range = spendingRangeOf(params.range);
  const window = useMemo(() => rangeWindow(data, range), [data, range]);
  const asked = params.month ?? null;
  const picked = asked !== null && window.months.includes(asked) ? asked : null;
  const figures = useMemo(() => spendingFigures(window, today), [window, today]);
  // Without a pick, the latest month shows beside the chart.
  const month = picked ?? window.months[window.months.length - 1] ?? null;
  const rows = useMemo(() => (month === null ? [] : monthBreakdown(window, month, today)), [window, month, today]);
  const heat = useMemo(() => heatTableData(window), [window]);
  const pickMonth = (clicked: string): void => {
    if (window.months.includes(clicked)) {
      // Picking a month is picking an item: a new history entry (RD1).
      openRoute(routeTo("spending", { ...(range === defaultSpendingRange ? {} : { range }), month: clicked }));
    }
  };
  // Colours follow every category of the whole history, so a category keeps its colour across ranges.
  const orderedIDs = useMemo(() => data.series.map((series) => series.categoryId), [data]);
  const colourOf = (id: string): string => categoryColour(id, orderedIDs, theme);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const option = useMemo(() => {
    const shown = window.series.map((series) => series.categoryId).filter((id) => !hidden.has(id));

    return spendingOption(window, shown, (id) => categoryColour(id, orderedIDs, theme), figures.soFar, picked, currency, theme);
  }, [window, hidden, orderedIDs, figures.soFar, picked, currency, theme]);
  useEffect(() => {
    if (asked !== null && picked === null) {
      // A month outside the range (or malformed) drops out of the address (RD1).
      openRoute(routeTo("spending", range === defaultSpendingRange ? {} : { range }), { replace: true });
    }
  }, [asked, picked, range]);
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

  return (
    <div class="view-stack" id="spending-view">
      <section class="card" aria-labelledby="spending-heading">
        {head}
        <p class="visually-hidden" id="spending-summary">
          {t("spending.total", { from: monthName(first), to: monthName(last), amount: money(figures.totalMinor) })}
        </p>
        <FigureTiles
          id="spending-figures"
          figures={[
            {
              id: "spending-figure-total",
              label: t("spending.figure.total", { count: String(window.months.length) }),
              value: money(figures.totalMinor),
              note: figures.soFar === null ? t("spending.figure.span", { from: monthName(first), to: monthName(last) }) : t("spending.figure.soFarNote", { month: monthName(figures.soFar) }),
            },
            {
              id: "spending-figure-average",
              label: t("spending.figure.average"),
              value: figures.averageMinor === null ? "—" : money(figures.averageMinor),
              note: t("spending.figure.wholeMonths", { count: String(figures.wholeMonths) }),
            },
            {
              id: "spending-figure-biggest",
              label: t("spending.figure.biggest"),
              value: figures.biggest === null ? "—" : money(figures.biggest.amountMinor),
              note: figures.biggest === null ? undefined : monthName(figures.biggest.month),
            },
            {
              id: "spending-figure-smallest",
              label: t("spending.figure.smallest"),
              value: figures.smallest === null ? "—" : money(figures.smallest.amountMinor),
              note: figures.smallest === null ? undefined : monthName(figures.smallest.month),
            },
          ]}
        />
        <div class="spending-chips" id="spending-chips" role="group" aria-label={t("spending.chips")}>
          <span class="spending-chips-label" aria-hidden="true">
            {t("spending.show")}
          </span>
          {window.series.map((series) => (
            <button
              key={series.categoryId}
              type="button"
              class="legend-chip"
              data-category-id={series.categoryId}
              aria-pressed={!hidden.has(series.categoryId)}
              onClick={() => {
                const next = new Set(hidden);
                if (next.has(series.categoryId)) {
                  next.delete(series.categoryId);
                } else {
                  next.add(series.categoryId);
                }
                setHidden(next);
              }}
            >
              <span class="share-dot" style={{ background: colourOf(series.categoryId) }} aria-hidden="true" />
              {series.name}
            </button>
          ))}
        </div>
        <div class="spending-body">
          <div class="spending-chart-box">
            <Chart
              id="spending-chart"
              option={option}
              label={t("spending.chartLabel", { currency, from: monthName(first), to: monthName(last) })}
              onClick={(params: ChartClick) => {
                if (typeof params.name === "string") {
                  pickMonth(params.name);
                }
              }}
            />
            <p class="chart-caption" id="spending-caption">
              {figures.soFar === null ? t("spending.caption") : `${t("spending.captionSoFar", { month: monthName(figures.soFar) })} ${t("spending.caption")}`}
            </p>
          </div>
          {month !== null && (
            <SpendingMonth
              month={month}
              rows={rows}
              currency={currency}
              soFar={month === figures.soFar}
              picked={picked !== null}
              averageMinor={figures.averageMinor}
              colourOf={colourOf}
              onPrevious={step(-1)}
              onNext={step(1)}
            />
          )}
        </div>
      </section>
      <HeatTable table={heat} currency={currency} picked={picked} soFar={figures.soFar} colourOf={colourOf} onPickMonth={pickMonth} />
    </div>
  );
}
