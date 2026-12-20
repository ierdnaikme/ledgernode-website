import type { EChartsOption } from "echarts";
import { useMemo, useState } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { Icon } from "../app/icons";
import { routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatMoney, formatPercent } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { ReportClient } from "../reports/run";
import { Chart, type ChartClick } from "./Chart";
import { RouteLink } from "./DashboardView";
import { FigureTiles } from "./Figures";
import { chartNumber } from "./money";
import { loadFlowPayees, loadMoneyFlow, type MoneyFlow, perHundred, type PerHundredInput } from "./moneyFlowData";
import { paymentsText } from "./payeesData";
import { activeKey, loadPeriodChoices, type Period, periodLabel, resolvePeriod } from "./period";
import { PeriodPicker } from "./PeriodPicker";
import { type ChartTheme, categoryColour, useChartTheme } from "./theme";
import { useAsync } from "./useAsync";

interface FlowNode {
  /** Unique key: a category name can repeat between income and spending. */
  readonly name: string;
  readonly title: string;
  readonly amountText: string;
  /** Non-null on right-hand sinks so the label reads `<name> €… · N%`. */
  readonly shareText: string | null;
  readonly itemStyle: { readonly color: string; readonly opacity?: number };
  /** The middle node's label sits above it; the picked node's is bold. */
  readonly label?: Readonly<Record<string, unknown>>;
}

interface FlowLink {
  readonly source: string;
  readonly target: string;
  readonly value: number;
  /** Tinted by the outer node: an income source on the left, a category on the right. */
  readonly lineStyle: { readonly color: "source" | "target"; readonly opacity?: number };
}

interface FlowListItem {
  readonly key: string;
  readonly title: string;
  readonly amountMinor: bigint;
  readonly colour: string;
  readonly side: "in" | "out";
  readonly category: { readonly kind: "expense" | "income"; readonly categoryID: string } | null;
}

/** What flows through "Money in": income categories, refund categories and savings. */
function middleAmount(data: MoneyFlow): bigint {
  const positives = (rows: MoneyFlow["income"]): bigint =>
    rows.reduce((sum, row) => (BigInt(row.netMinor) > 0n ? sum + BigInt(row.netMinor) : sum), 0n);

  return positives(data.income) + BigInt(data.refundsMinor) + BigInt(data.shortfallMinor);
}

function shareOf(part: bigint, total: bigint): number {
  if (total <= 0n || part <= 0n) {
    return 0;
  }

  return Number((part * 10_000n) / total) / 10_000;
}

/** Formats a whole currency amount (e.g. `€100`, `€32`, `RON 100`) for the per-100 bar. */
function wholeCurrency(units: number, currency: string): string {
  try {
    return new Intl.NumberFormat(language, { style: "currency", currency, maximumFractionDigits: 0 }).format(units);
  } catch {
    return `${currency} ${String(units)}`;
  }
}

const middleKey = "middle";
const notSpentKey = "not-spent";
const savingsKey = "savings";

/** Builds the list items matching every Sankey source and sink, in display order. */
function flowListItems(data: MoneyFlow, theme: ChartTheme): readonly FlowListItem[] {
  const incomeColour = theme.palette[2] ?? theme.text;
  const items: FlowListItem[] = [];
  for (const row of data.spending.filter((category) => BigInt(category.netMinor) > 0n)) {
    items.push({
      key: `out:${row.categoryID}`,
      title: row.name,
      amountMinor: BigInt(row.netMinor),
      colour: categoryColour(row.categoryID, data.colourOrder, theme),
      side: "out",
      category: { kind: "expense", categoryID: row.categoryID },
    });
  }
  for (const row of data.income.filter((category) => BigInt(category.netMinor) < 0n)) {
    items.push({
      key: `reversed:${row.categoryID}`,
      title: t("flow.reversalSink", { category: row.name }),
      amountMinor: -BigInt(row.netMinor),
      colour: incomeColour,
      side: "out",
      category: { kind: "income", categoryID: row.categoryID },
    });
  }
  if (BigInt(data.notSpentMinor) > 0n) {
    items.push({
      key: notSpentKey,
      title: t("flow.notSpent"),
      amountMinor: BigInt(data.notSpentMinor),
      colour: theme.palette[7] ?? theme.text,
      side: "out",
      category: null,
    });
  }
  for (const row of data.income.filter((category) => BigInt(category.netMinor) > 0n)) {
    items.push({
      key: `in:${row.categoryID}`,
      title: row.name,
      amountMinor: BigInt(row.netMinor),
      colour: incomeColour,
      side: "in",
      category: { kind: "income", categoryID: row.categoryID },
    });
  }
  for (const row of data.spending.filter((category) => BigInt(category.netMinor) < 0n)) {
    items.push({
      key: `refund:${row.categoryID}`,
      title: t("flow.refundSource", { category: row.name }),
      amountMinor: -BigInt(row.netMinor),
      colour: categoryColour(row.categoryID, data.colourOrder, theme),
      side: "in",
      category: { kind: "expense", categoryID: row.categoryID },
    });
  }
  if (BigInt(data.shortfallMinor) > 0n) {
    items.push({
      key: savingsKey,
      title: t("flow.savings"),
      amountMinor: BigInt(data.shortfallMinor),
      colour: theme.palette[6] ?? theme.text,
      side: "in",
      category: null,
    });
  }

  return items;
}

/**
 * Sankey option rebuilt declaratively when `pickedKey` changes (RD8: no `dispatchAction`):
 * right-hand labels read `<name> €… · N%`, picked links sit at high opacity and others fade.
 */
function flowOption(data: MoneyFlow, pickedKey: string | null, currency: string, theme: ChartTheme): EChartsOption {
  const money = (amount: number | bigint): string => formatMoney(amount, currency, language);
  const positive = (net: number | bigint): boolean => BigInt(net) > 0n;
  const incomeColour = theme.palette[2] ?? theme.text;
  const middle = middleAmount(data);
  const nodes: FlowNode[] = [];
  const links: FlowLink[] = [];
  const nodeOpacity = (name: string): number => (pickedKey === null || name === pickedKey || name === middleKey ? 1 : 0.35);
  const addNode = (name: string, title: string, amount: number | bigint, color: string, shareText: string | null): void => {
    nodes.push({
      name,
      title,
      amountText: money(amount),
      shareText,
      itemStyle: { color, opacity: nodeOpacity(name) },
      ...(name === pickedKey ? { label: { fontWeight: 700 } } : {}),
    });
  };
  const addLink = (source: string, target: string, value: number): void => {
    const color = source === middleKey ? "target" : "source";
    links.push({
      source,
      target,
      value,
      lineStyle: pickedKey === null ? { color } : { color, opacity: source === pickedKey || target === pickedKey ? 0.6 : 0.08 },
    });
  };

  // Left column: income categories, refund-only categories, savings. Right column: spending
  // categories, reversed income, "not spent". Every category is drawn and both sides balance.
  for (const row of data.income.filter((category) => positive(category.netMinor))) {
    addNode(`in:${row.categoryID}`, row.name, row.netMinor, incomeColour, null);
    addLink(`in:${row.categoryID}`, middleKey, chartNumber(row.netMinor));
  }
  for (const row of data.spending.filter((category) => BigInt(category.netMinor) < 0n)) {
    const amount = -BigInt(row.netMinor);
    addNode(`refund:${row.categoryID}`, t("flow.refundSource", { category: row.name }), amount, categoryColour(row.categoryID, data.colourOrder, theme), null);
    addLink(`refund:${row.categoryID}`, middleKey, chartNumber(amount));
  }
  if (positive(data.shortfallMinor)) {
    addNode(savingsKey, t("flow.savings"), data.shortfallMinor, theme.palette[6] ?? theme.text, null);
    addLink(savingsKey, middleKey, chartNumber(data.shortfallMinor));
  }
  addNode(middleKey, t("flow.middle"), middle, theme.text, null);
  const sinkTitles: string[] = [];
  const addSink = (key: string, title: string, amount: number | bigint, color: string): void => {
    const shareText = formatPercent(shareOf(BigInt(amount), middle), language);
    addNode(key, title, amount, color, shareText);
    addLink(middleKey, key, chartNumber(amount));
    sinkTitles.push(`${title} ${money(amount)} · ${shareText}`);
  };
  for (const row of data.spending.filter((category) => positive(category.netMinor))) {
    addSink(`out:${row.categoryID}`, row.name, row.netMinor, categoryColour(row.categoryID, data.colourOrder, theme));
  }
  for (const row of data.income.filter((category) => BigInt(category.netMinor) < 0n)) {
    addSink(`reversed:${row.categoryID}`, t("flow.reversalSink", { category: row.name }), -BigInt(row.netMinor), incomeColour);
  }
  if (positive(data.notSpentMinor)) {
    addSink(notSpentKey, t("flow.notSpent"), data.notSpentMinor, theme.palette[7] ?? theme.text);
  }
  // The right column's labels sit outside the plot area: reserve their width (12 px text, about
  // 7.2 px per character) so none is clipped.
  const labelRoom = Math.ceil(Math.max(0, ...sinkTitles.map((title) => title.length)) * 7.2) + 28;
  const titles = new Map(nodes.map((node) => [node.name, node.title]));

  return {
    textStyle: { color: theme.text },
    tooltip: {
      trigger: "item",
      renderMode: "richText", // the HTML tooltip would write inline style="" markup, which the CSP forbids
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const params = Array.isArray(raw) ? raw[0] : raw;
        const item: unknown = params?.data;
        if (typeof item !== "object" || item === null) {
          return "";
        }
        if ("source" in item && "target" in item && "value" in item && typeof item.value === "number") {
          const from = titles.get(String(item.source)) ?? "";
          const to = titles.get(String(item.target)) ?? "";

          return `${from} > ${to}\n${money(item.value)}`;
        }
        if ("title" in item && "amountText" in item) {
          const share = "shareText" in item && typeof item.shareText === "string" ? ` · ${item.shareText}` : "";

          return `${String(item.title)}\n${String(item.amountText)}${share}`;
        }

        return "";
      },
    },
    series: [
      {
        type: "sankey",
        left: 8,
        right: labelRoom,
        top: 44, // room for the middle node's label above it
        bottom: 8,
        draggable: false,
        // Keep the list's order (largest category first, "Not spent" last) instead of reordering.
        layoutIterations: 0,
        nodeWidth: 14,
        nodeGap: 10,
        // No emphasis.focus: picking rebuilds the option declaratively (RD8) and avoids stale blur.
        lineStyle: { opacity: 0.3, curveness: 0.5 },
        label: {
          color: theme.text,
          fontSize: 12,
          formatter: (params) => {
            const item: unknown = params.data;
            if (typeof item !== "object" || item === null || !("title" in item) || !("amountText" in item)) {
              return params.name;
            }
            if (params.name === middleKey) {
              return `{title|${String(item.title)}}\n{amount|${String(item.amountText)}}`;
            }
            if ("shareText" in item && typeof item.shareText === "string") {
              return `${String(item.title)} ${String(item.amountText)} · ${item.shareText}`;
            }

            return `${String(item.title)} ${String(item.amountText)}`;
          },
          rich: {
            title: { color: theme.text, fontSize: 12, fontWeight: 700, lineHeight: 16 },
            amount: { color: theme.muted, fontSize: 12, lineHeight: 16 },
          },
        },
        data: nodes.map((node) => (node.name === middleKey ? { ...node, label: { position: "top", align: "left", distance: 6 } } : node)),
        links,
      },
    ],
  };
}

/** Builds the outflows passed into `perHundred` (top six spending categories, other spending, not spent). */
function perHundredInputs(data: MoneyFlow, theme: ChartTheme): readonly PerHundredInput[] {
  const positiveSpending = data.spending.filter((row) => BigInt(row.netMinor) > 0n);
  const top = positiveSpending.slice(0, 6);
  const rest = positiveSpending.slice(6).reduce((sum, row) => sum + BigInt(row.netMinor), 0n);
  const inputs: PerHundredInput[] = top.map((row) => ({
    id: `out:${row.categoryID}`,
    label: row.name,
    amountMinor: BigInt(row.netMinor),
    colour: categoryColour(row.categoryID, data.colourOrder, theme),
  }));
  if (rest > 0n) {
    inputs.push({ id: "other-spending", label: t("flow.otherSpending"), amountMinor: rest, colour: theme.muted });
  }
  for (const row of data.income.filter((category) => BigInt(category.netMinor) < 0n)) {
    inputs.push({
      id: `reversed:${row.categoryID}`,
      label: t("flow.reversalSink", { category: row.name }),
      amountMinor: -BigInt(row.netMinor),
      colour: theme.palette[2] ?? theme.text,
    });
  }
  if (BigInt(data.notSpentMinor) > 0n) {
    inputs.push({
      id: notSpentKey,
      label: t("flow.notSpent"),
      amountMinor: BigInt(data.notSpentMinor),
      colour: theme.palette[7] ?? theme.text,
    });
  }

  return inputs;
}

/**
 * The picked flow's inset at the bottom of "Where it went" (P9): its amount, its share of what came
 * in, its top three payees and, for a spending category, a link to it in Categories.
 */
function PickedFlowPayees(props: {
  readonly client: ReportClient;
  readonly currency: string;
  readonly period: Period;
  readonly item: FlowListItem;
  readonly middle: bigint;
}) {
  const { client, currency, period, item, middle } = props;
  const category = item.category;
  const loaded = useAsync(
    async () =>
      category === null
        ? null
        : loadFlowPayees(client, {
            kind: category.kind,
            categoryID: category.categoryID,
            currency,
            startDate: period.startDate,
            endDateExclusive: period.endDateExclusive,
          }),
    [client, currency, period.startDate, period.endDateExclusive, category?.kind, category?.categoryID],
  );
  const percent = formatPercent(shareOf(item.amountMinor, middle), language);
  const payees = loaded.status === "ready" && loaded.value !== null ? loaded.value.slice(0, 3) : [];

  return (
    <div class="flow-picked" id="flow-picked" data-flow-key={item.key}>
      <h4 id="flow-picked-heading">{t("flow.pickedTitle", { name: item.title, amount: formatMoney(item.amountMinor, currency, language) })}</h4>
      {category === null ? (
        <p class="flow-picked-line">{item.key === notSpentKey ? t("flow.notSpentNote") : t("flow.savingsNote")}</p>
      ) : loaded.status === "loading" ? (
        <p role="status">{t("views.loading")}</p>
      ) : loaded.status === "error" ? (
        <p class="error">{t("views.error")}</p>
      ) : payees.length === 0 ? (
        <>
          <p class="flow-picked-line" id="flow-picked-line">
            {t("flow.pickedShare", { percent })}
          </p>
          <p class="hint">{t("flow.noPayees")}</p>
        </>
      ) : (
        <>
          <p class="flow-picked-line" id="flow-picked-line">
            {t("flow.pickedLine", { percent })}
          </p>
          <ul class="flow-payees" id="flow-picked-payees">
            {payees.map((payee) => {
              const name = payee.name ?? t("categories.noPayee");

              return (
                <li key={payee.payeeID ?? "__none__"} data-payee-id={payee.payeeID ?? undefined} title={paymentsText(payee.transactionCount, language)}>
                  <span class="sm-name">
                    {payee.payeeID !== null ? (
                      <RouteLink to={routeTo("payees", { payee: payee.payeeID })} class="cd-payee-link">
                        {name}
                      </RouteLink>
                    ) : (
                      name
                    )}
                  </span>
                  <span class="sm-amount">{formatMoney(payee.amountMinor, currency, language)}</span>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {category?.kind === "expense" && (
        <RouteLink to={routeTo("categories", { category: category.categoryID })} id="flow-picked-open" class="pd-all">
          {t("flow.openCategory", { category: item.title })}
          <Icon name="arrow-right" size={15} />
        </RouteLink>
      )}
    </div>
  );
}

export function MoneyFlowView({ client, currency }: { readonly client: ReportClient; readonly currency: string }) {
  const choices = useAsync(() => loadPeriodChoices(client, currency), [client, currency]);
  const ready = choices.status === "ready" ? choices.value : null;

  return (
    <section class="card" id="flow-view" aria-labelledby="flow-heading">
      <ViewHead id="flow-heading" icon="flow" hue="teal" actions={ready === null ? undefined : <PeriodPicker choices={ready} currency={currency} inline />}>
        {t("flow.heading")}
      </ViewHead>
      {choices.status === "loading" && <p role="status">{t("views.loading")}</p>}
      {choices.status === "error" && <p class="error">{t("views.error")}</p>}
      {choices.status === "ready" &&
        (ready === null ? (
          <p id="flow-empty">{t("categories.noData", { currency })}</p>
        ) : (
          <FlowBody client={client} currency={currency} period={resolvePeriod(ready, activeKey(ready, currency))} />
        ))}
    </section>
  );
}

function FlowBody({ client, currency, period }: { readonly client: ReportClient; readonly currency: string; readonly period: Period }) {
  const { startDate, endDateExclusive } = period;
  const scope = `${currency}|${startDate}|${endDateExclusive}`;
  const data = useAsync(() => loadMoneyFlow(client, currency, { startDate, endDateExclusive }), [client, currency, startDate, endDateExclusive]);
  const theme = useChartTheme();
  const [picked, setPicked] = useState<{ readonly scope: string; readonly key: string } | null>(null);
  const pickedKey = picked?.scope === scope ? picked.key : null;
  const ready = data.status === "ready" ? data.value : null;
  const items = useMemo(() => (ready === null ? [] : flowListItems(ready, theme)), [ready, theme]);
  const option = useMemo(() => (ready === null ? null : flowOption(ready, pickedKey, currency, theme)), [ready, pickedKey, currency, theme]);
  const hundred = useMemo(() => (ready === null ? [] : perHundred(perHundredInputs(ready, theme))), [ready, theme]);
  const label = periodLabel(period);

  if (data.status === "loading") {
    return <p role="status">{t("views.loading")}</p>;
  }
  if (data.status === "error") {
    return <p class="error">{t("views.error")}</p>;
  }
  if (ready === null || option === null) {
    return <p id="flow-empty">{t("flow.empty", { currency, period: label })}</p>;
  }

  const money = (amount: number | bigint): string => formatMoney(amount, currency, language);
  const left = BigInt(ready.notSpentMinor) - BigInt(ready.shortfallMinor); // incomeTotal - spendingTotal
  const middle = middleAmount(ready);
  const incomeMinor = BigInt(ready.incomeTotalMinor);
  const spendingMinor = BigInt(ready.spendingTotalMinor);
  const positiveSpending = ready.spending.filter((row) => BigInt(row.netMinor) > 0n);
  const biggest = positiveSpending[0] ?? null;
  const positiveIncomeCount = ready.income.filter((row) => BigInt(row.netMinor) > 0n).length;
  const togglePick = (key: string): void => {
    setPicked((current) => (current?.scope === scope && current.key === key ? null : { scope, key }));
  };
  const pickedItem = items.find((item) => item.key === pickedKey) ?? null;
  const outs = items.filter((item) => item.side === "out");
  const ins = items.filter((item) => item.side === "in");
  // One plain income source says nothing the Sankey does not: list the inflows only when there are
  // several, or refunds or savings among them.
  const showIns = ins.length > 1 || ins.some((item) => !item.key.startsWith("in:"));
  const largest = items.reduce((max, item) => (item.amountMinor > max ? item.amountMinor : max), 0n);
  const percentOfIncome = (amount: bigint): string => formatPercent(shareOf(amount, incomeMinor), language);
  const flowRow = (item: FlowListItem) => {
    const width = largest > 0n ? Number((item.amountMinor * 1000n) / largest) / 10 : 0;

    return (
      <li key={item.key}>
        <button type="button" class="flow-item" data-flow-key={item.key} aria-pressed={item.key === pickedKey} onClick={() => togglePick(item.key)}>
          <span class="flow-swatch" style={{ background: item.colour }} aria-hidden="true" />
          <span class="fi-main">
            <span class="fi-name">{item.title}</span>
            <span class="fi-track" aria-hidden="true">
              <span style={{ width: `${String(width)}%`, background: item.colour }} />
            </span>
          </span>
          <span class="fi-end">
            <span class="fi-amount">{money(item.amountMinor)}</span>
            <span class="fi-share">{t("flow.ofIncome", { percent: formatPercent(shareOf(item.amountMinor, middle), language) })}</span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <>
      <p class="visually-hidden" id="flow-summary">
        {left >= 0n
          ? t("flow.total", { income: money(ready.incomeTotalMinor), spending: money(ready.spendingTotalMinor), notSpent: money(left) })
          : t("flow.totalShortfall", {
              income: money(ready.incomeTotalMinor),
              spending: money(ready.spendingTotalMinor),
              shortfall: money(-left),
            })}
      </p>
      <FigureTiles
        id="flow-figures"
        figures={[
          {
            id: "flow-figure-in",
            label: t("flow.figure.cameIn"),
            value: money(incomeMinor),
            hue: "ok",
            note:
              positiveIncomeCount === 0
                ? t("flow.figure.noIncome")
                : positiveIncomeCount === 1
                  ? t("flow.figure.sources.one")
                  : t("flow.figure.sources.other", { count: String(positiveIncomeCount) }),
          },
          {
            id: "flow-figure-spent",
            label: t("flow.figure.spent"),
            value: money(spendingMinor),
            hue: "rose",
            note:
              incomeMinor > 0n
                ? t("flow.figure.shareOfIncome", { percent: percentOfIncome(spendingMinor) })
                : positiveSpending.length === 1
                  ? t("flow.figure.categories.one")
                  : t("flow.figure.categories.other", { count: String(positiveSpending.length) }),
          },
          BigInt(ready.shortfallMinor) > 0n
            ? {
                id: "flow-figure-left",
                label: t("flow.savings"),
                value: money(ready.shortfallMinor),
                note: t("flow.figure.shortfallNote"),
              }
            : {
                id: "flow-figure-left",
                label: t("flow.notSpent"),
                value: money(ready.notSpentMinor),
                note: incomeMinor > 0n ? t("flow.figure.stillInAccounts", { percent: percentOfIncome(BigInt(ready.notSpentMinor)) }) : undefined,
              },
          {
            id: "flow-figure-biggest",
            label: t("flow.figure.biggest"),
            value: biggest === null ? "—" : biggest.name,
            valueClass: "flow-biggest-name",
            note:
              biggest === null
                ? undefined
                : incomeMinor > 0n
                  ? t("flow.figure.biggestNote", { amount: money(biggest.netMinor), percent: percentOfIncome(BigInt(biggest.netMinor)) })
                  : money(biggest.netMinor),
          },
        ]}
      />
      <div class="flow-body">
        <div class="flow-main">
          <Chart
            id="flow-chart"
            option={option}
            label={t("flow.chartLabel", { currency, period: label })}
            onClick={(params: ChartClick) => {
              const clicked = typeof params.name === "string" ? params.name : null;
              if (clicked !== null && clicked !== middleKey && items.some((item) => item.key === clicked)) {
                togglePick(clicked);
              }
            }}
          />
          <p class="flow-caption" id="flow-caption">
            {t("flow.caption")}
            {BigInt(ready.transfersOutMinor) > 0n && (
              <>
                {" "}
                <span id="flow-transfers">{t("flow.transfersOut", { amount: money(ready.transfersOutMinor) })}</span>
              </>
            )}
          </p>
        </div>
        <section class="flow-panel" aria-labelledby="flow-outflows-heading">
          <h3 class="flow-panel-heading" id="flow-outflows-heading">
            {t("flow.outflows")}
          </h3>
          <ul class="flow-list" id="flow-list" aria-label={t("flow.listLabel")}>
            {outs.map(flowRow)}
          </ul>
          {showIns && (
            <>
              <h3 class="flow-panel-heading" id="flow-inflows-heading">
                {t("flow.inflows")}
              </h3>
              <ul class="flow-list" id="flow-inflows" aria-labelledby="flow-inflows-heading">
                {ins.map(flowRow)}
              </ul>
            </>
          )}
          {pickedItem !== null ? (
            <PickedFlowPayees client={client} currency={currency} period={period} item={pickedItem} middle={middle} />
          ) : (
            <p class="hint flow-pick-hint">{t("flow.pickHint")}</p>
          )}
        </section>
      </div>
      {hundred.length > 0 && (
        <section class="flow-hundred" id="flow-per-hundred" aria-labelledby="flow-hundred-heading">
          <h3 id="flow-hundred-heading">{t("flow.perHundred", { unit: wholeCurrency(100, currency) })}</h3>
          <div
            class="share-bar"
            role="img"
            aria-label={t("flow.perHundredLabel", {
              unit: wholeCurrency(100, currency),
              parts: hundred.map((part) => `${part.label} ${wholeCurrency(part.units, currency)}`).join(", "),
            })}
          >
            {hundred.map((part) =>
              part.units > 0 ? <span key={part.id} class="share-part" style={{ width: `${String(part.units)}%`, background: part.colour }} /> : null,
            )}
          </div>
          <ul class="share-legend">
            {hundred.map((part) => (
              <li key={part.id} data-part-id={part.id} data-units={String(part.units)}>
                <span class="share-dot" style={{ background: part.colour }} aria-hidden="true" />
                <span class="share-name">{part.label}</span>
                <span class="share-percent">{wholeCurrency(part.units, currency)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
