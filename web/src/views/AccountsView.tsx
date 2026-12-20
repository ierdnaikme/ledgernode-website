import type { EChartsOption } from "echarts";
import { useMemo, useState } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { Icon } from "../app/icons";
import { openRoute, route, routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatDate, formatDecimal, formatMoney, formatMonth, minorUnitExponent } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { AccountBalance } from "../reports/balanceReports";
import type { NetWorthPoint } from "../reports/netWorthReport";
import { checkedSum } from "../reports/payeeSpending";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { type AccountDetail, accountHue, accountIcon, type AccountsPage, type BalancePoint, lineDays, loadAccountsPage } from "./accountsData";
import { Chart } from "./Chart";
import { addMonths, daysIn } from "./dashboardData";
import { RouteLink } from "./DashboardView";
import { ShareBar } from "./Figures";
import { todayLocal } from "./filters";
import { chartNumber, formatAxisMoney } from "./money";
import { type ChartTheme, useChartTheme } from "./theme";
import { useAsync, useKeepReady } from "./useAsync";

export { accountHue, accountIcon };

/** The net worth chart's ranges (RD12); the route carries the key, 1Y when absent. */
export const accountRanges = ["1m", "3m", "1y", "all"] as const;
export type AccountRange = (typeof accountRanges)[number];
export const defaultAccountRange: AccountRange = "1y";

const rangeMonths: Readonly<Record<Exclude<AccountRange, "all">, number>> = { "1m": 1, "3m": 3, "1y": 12 };

interface AccountsData {
  readonly balances: readonly AccountBalance[];
  /** `null` when the currency has no transactions. */
  readonly history: readonly NetWorthPoint[] | null;
}

const dayMs = 86_400_000;

function toTimestamp(isoDate: string): number {
  return Date.parse(`${isoDate}T00:00:00Z`);
}

function toIsoDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

/** `date` moved back `months` calendar months, the day clamped to the shorter month. */
export function monthsBefore(date: string, months: number): string {
  const month = addMonths(date.slice(0, 7), -months);
  const day = Math.min(Number(date.slice(8, 10)), daysIn(month));

  return `${month}-${String(day).padStart(2, "0")}`;
}

/**
 * The window a range covers: it ends today (or at the last transaction, if that is later) and starts
 * the range's length before, but never before the first transaction. "All" starts at the first
 * transaction. The start is always before the end.
 */
export function rangeWindow(range: AccountRange, bounds: { readonly first: string; readonly last: string }, today: string): { readonly startDate: string; readonly endDate: string } {
  const endDate = bounds.last > today ? bounds.last : today;
  const wanted = range === "all" ? bounds.first : monthsBefore(endDate, rangeMonths[range]);
  const startDate = wanted < bounds.first ? bounds.first : wanted;

  return { startDate: startDate < endDate ? startDate : toIsoDate(toTimestamp(endDate) - dayMs), endDate };
}

async function load(client: ReportClient, currency: string, range: AccountRange, today: string): Promise<AccountsData> {
  const [all, bounds] = await Promise.all([
    runReport(client, "accountBalances", { includeArchived: false }),
    runReport(client, "transactionDateBounds", { currency }),
  ]);
  const balances = all.filter((account) => account.currency === currency);
  if (bounds === null) {
    return { balances, history: null };
  }
  const history = await runReport(client, "netWorthHistory", { currency, ...rangeWindow(range, bounds, today), includeArchived: false });

  return { balances, history };
}

/** Picks clean rounded Y-axis bounds (in minor units) with 3 intervals so balance growth is clearly legible. */
function smartYBounds(values: readonly number[], currency: string): { readonly min: number; readonly max: number; readonly interval: number } | null {
  if (values.length === 0) {
    return null;
  }
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const unit = 10 ** minorUnitExponent(currency);
  const span = maxVal - minVal;
  if (span === 0) {
    const pad = Math.max(unit * 100, Math.abs(minVal) * 0.1);
    const step = niceStep((pad * 2) / 3, unit);
    const lo = Math.floor((minVal - pad) / step) * step;

    return { min: lo, max: lo + step * 3, interval: step };
  }
  const step = niceStep((span * 1.15) / 3, unit);
  const lo = Math.floor(minVal / step) * step;
  const hi = Math.ceil(maxVal / step) * step;
  const finalMax = hi <= lo + step ? lo + step * 3 : Math.max(hi, lo + step * 3);
  const count = Math.round((finalMax - lo) / step);
  if (count > 5) {
    const bigger = niceStep((maxVal - lo) / 3, unit);
    const biggerLo = Math.floor(minVal / bigger) * bigger;

    return { min: biggerLo, max: biggerLo + bigger * 3, interval: bigger };
  }

  return { min: lo, max: finalMax, interval: step };
}

function niceStep(rawMinor: number, unit: number): number {
  const rawMajor = Math.max(1, rawMinor / unit);
  const magnitude = 10 ** Math.floor(Math.log10(rawMajor));
  const fraction = rawMajor / magnitude;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;

  return Math.round(nice * magnitude * unit);
}

function netWorthOption(history: readonly NetWorthPoint[], currency: string, theme: ChartTheme): EChartsOption {
  const color = theme.palette[4] ?? theme.palette[0] ?? theme.text;
  const axisText = { color: theme.muted };
  const points = history.map((point) => [toTimestamp(point.localDate), chartNumber(point.balanceMinor)] as [number, number]);
  const lastPoint = points[points.length - 1];
  const bounds = smartYBounds(
    points.map((p) => p[1]),
    currency,
  );

  return {
    useUTC: true,
    textStyle: { color: theme.text },
    grid: { left: 8, right: 18, top: 14, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      renderMode: "richText", // the HTML tooltip would write inline style="" markup, which the CSP forbids
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const first = Array.isArray(raw) ? raw[0] : raw;
        const point = first?.value;
        if (!Array.isArray(point)) {
          return "";
        }
        const [timestamp, minor] = point as [number, number];

        return `${formatDate(toIsoDate(timestamp), language)}\n${formatMoney(minor, currency, language)}`;
      },
    },
    xAxis: {
      type: "time",
      axisLine: { lineStyle: { color: theme.grid } },
      axisTick: { show: false },
      axisLabel: { ...axisText, formatter: (value: number) => formatMonth(toIsoDate(value).slice(0, 7), language) },
    },
    yAxis: {
      type: "value",
      scale: true,
      ...(bounds === null ? {} : { min: bounds.min, max: bounds.max, interval: bounds.interval }),
      splitLine: { lineStyle: { color: theme.grid } },
      axisLabel: { ...axisText, formatter: (value: number) => formatAxisMoney(value, currency, language) },
    },
    series: [
      {
        type: "line",
        step: "end",
        showSymbol: false,
        lineStyle: { color, width: 2.25 },
        itemStyle: { color },
        areaStyle: { color, opacity: 0.09 },
        data: points,
        ...(lastPoint === undefined
          ? {}
          : {
              markPoint: {
                silent: true,
                symbol: "circle",
                symbolSize: 9,
                itemStyle: { color: theme.surface, borderColor: color, borderWidth: 2.5 },
                label: { show: false },
                data: [{ name: t("accounts.netWorthLabel"), coord: lastPoint }],
              },
            }),
      },
    ],
  };
}

function RangeSwitch({ range }: { readonly range: AccountRange }) {
  return (
    <div class="range-switch" role="group" aria-label={t("accounts.rangeLabel")}>
      {accountRanges.map((key) => (
        <button
          key={key}
          type="button"
          id={`accounts-range-${key}`}
          class="range-option"
          aria-pressed={key === range}
          aria-label={t(`accounts.rangeName.${key}`)}
          onClick={() => {
            // Moving between ranges replaces the history entry (RD1).
            openRoute(routeTo("accounts", key === defaultAccountRange ? {} : { range: key }), { replace: true });
          }}
        >
          {t(`accounts.rangeShort.${key}`)}
        </button>
      ))}
    </div>
  );
}

interface ChangeSummary {
  readonly text: string;
  readonly tone: "pos" | "neg" | "flat";
}

function changeSummary(history: readonly NetWorthPoint[], currency: string, range: AccountRange): ChangeSummary {
  const first = BigInt(history[0]?.balanceMinor ?? 0);
  const last = BigInt(history[history.length - 1]?.balanceMinor ?? 0);
  const change = last - first;
  const absChange = change < 0n ? -change : change;
  const amount = formatMoney(absChange, currency, language);
  const percent = first > 0n ? `${formatDecimal(Number((absChange * 1000n) / first) / 10, 1, language)}%` : null;

  if (range === "all") {
    const date = formatDate(history[0]?.localDate ?? "", language);
    if (change === 0n) {
      return { text: t("accounts.noChangeSince", { date }), tone: "flat" };
    }
    if (change > 0n) {
      return {
        text: percent === null ? t("accounts.changeSinceUp", { amount, date }) : t("accounts.changeSinceUpPercent", { amount, percent, date }),
        tone: "pos",
      };
    }

    return {
      text: percent === null ? t("accounts.changeSinceDown", { amount, date }) : t("accounts.changeSinceDownPercent", { amount, percent, date }),
      tone: "neg",
    };
  }

  const span = t(`accounts.rangeName.${range}`);
  if (change === 0n) {
    return { text: t("accounts.noChange", { span }), tone: "flat" };
  }
  if (change > 0n) {
    return {
      text: percent === null ? t("accounts.changeUp", { amount, span }) : t("accounts.changeUpPercent", { amount, percent, span }),
      tone: "pos",
    };
  }

  return {
    text: percent === null ? t("accounts.changeDown", { amount, span }) : t("accounts.changeDownPercent", { amount, percent, span }),
    tone: "neg",
  };
}

function WhereMoneyIs({ page, currency }: { readonly page: AccountsPage; readonly currency: string }) {
  if (page.whereMoneyIs.length === 0) {
    return null;
  }

  return (
    <div class="accounts-where">
      <h3 id="accounts-where-heading">{t("accounts.whereHeading")}</h3>
      <ShareBar
        id="accounts-where"
        label={t("accounts.whereLabel", {
          parts: page.whereMoneyIs.map((part) => `${t(`accounts.group.${part.type}`)} ${formatMoney(part.balanceMinor, currency, language)}`).join(", "),
        })}
        parts={page.whereMoneyIs.map((part) => ({
          id: part.type,
          label: t(`accounts.group.${part.type}`),
          value: part.balanceMinor,
          hue: accountHue[part.type],
        }))}
      />
      {page.debtsMinor < 0n && <p class="hint">{t("accounts.debtsNote")}</p>}
    </div>
  );
}

/** The SVG polyline of a balance line over `days` days ending at the last point: a step line, as the net worth chart. */
export function sparklinePoints(line: readonly BalancePoint[], days: number, width = 100, height = 28): string {
  if (line.length === 0) {
    return "";
  }
  const values = line.map((point) => Number(point.balanceMinor));
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const start = Date.parse(`${line[0]!.date}T00:00:00Z`);
  const x = (date: string): number => Math.min(width, Math.max(0, ((Date.parse(`${date}T00:00:00Z`) - start) / (days * 86_400_000)) * width));
  // A flat line sits in the middle; otherwise the lowest balance is at the bottom (1px margins).
  const y = (value: number): number => (span === 0 ? height / 2 : height - 1 - ((value - min) / span) * (height - 2));
  const out: string[] = [];
  let previous: number | null = null;
  for (const [index, point] of line.entries()) {
    const px = x(point.date);
    if (previous !== null) {
      out.push(`${px.toFixed(2)},${y(previous).toFixed(2)}`);
    }
    out.push(`${px.toFixed(2)},${y(values[index]!).toFixed(2)}`);
    previous = values[index]!;
  }

  return out.join(" ");
}

function isFlatLine(line: readonly BalancePoint[]): boolean {
  if (line.length <= 1) {
    return true;
  }
  const first = line[0]!.balanceMinor;

  return line.every((point) => point.balanceMinor === first);
}

export function Sparkline({ line, label }: { readonly line: readonly BalancePoint[]; readonly label: string }) {
  const flat = isFlatLine(line);

  return (
    <svg class={flat ? "account-line flat" : "account-line"} viewBox="0 0 100 28" preserveAspectRatio="none" role="img" aria-label={label} focusable="false">
      <polyline points={sparklinePoints(line, lineDays)} fill="none" stroke="currentColor" stroke-width="1.75" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
    </svg>
  );
}

function AccountRowLink({ account, currency }: { readonly account: AccountDetail; readonly currency: string }) {
  const first = account.line[0]?.balanceMinor ?? account.balanceMinor;
  const hue = account.archived ? "slate" : accountHue[account.type];
  const icon = account.archived ? "archive" : accountIcon[account.type];
  const hasIn = account.month.inMinor > 0n;
  const hasOut = account.month.outMinor > 0n;

  return (
    <li>
      <RouteLink to={routeTo("transactions", { account: account.id })} class={`account-row hue-${hue}`} data={{ "account-id": account.id }}>
        <span class={`tile account-tile hue-${hue}`} aria-hidden="true">
          <Icon name={icon} size={18} />
        </span>
        <span class="account-main">
          <span class="account-name">
            {account.name}
            {account.isDefault && <span class="account-default">{t("accounts.default")}</span>}
          </span>
          <span class="account-sub">
            {account.archived ? t("accounts.archivedType") : t(`accounts.type.${account.type}`)} ·{" "}
            {account.lastDate === null ? t("accounts.noTransactions") : t("accounts.lastDate", { date: formatDate(account.lastDate, language) })}
          </span>
        </span>
        <Sparkline
          line={account.line}
          label={t("accounts.lineLabel", { days: lineDays, from: formatMoney(first, currency, language), to: formatMoney(account.balanceMinor, currency, language) })}
        />
        <span class="account-month">
          {hasIn && <span class="account-in">{t("accounts.monthIn", { amount: formatMoney(account.month.inMinor, currency, language) })}</span>}
          {hasOut && <span class="account-out">{t("accounts.monthOut", { amount: formatMoney(account.month.outMinor, currency, language) })}</span>}
          {!hasIn && !hasOut && <span class="account-quiet">{t("accounts.noActivity")}</span>}
        </span>
        <span class={account.balanceMinor < 0n ? "account-balance neg" : "account-balance"}>{formatMoney(account.balanceMinor, currency, language)}</span>
        <span class="account-go" aria-hidden="true">
          <Icon name="arrow-right" size={18} />
        </span>
      </RouteLink>
    </li>
  );
}

/** Card 2: Your accounts grouped by type with column headers, archived toggle, and Net worth footer. */
function AccountsListCard({ page, currency }: { readonly page: AccountsPage; readonly currency: string }) {
  const [showArchived, setShowArchived] = useState(false);
  const archivedTotal = checkedSum(page.archived.map((account) => account.balanceMinor));

  return (
    <section class="card accounts-list-card" aria-labelledby="accounts-list-heading">
      <div class="accounts-list-head">
        <h2 id="accounts-list-heading">{t("accounts.yourAccounts")}</h2>
        <span class="hint">{t("accounts.clickHint")}</span>
        {page.archived.length > 0 && (
          <button
            type="button"
            id="accounts-archived-toggle"
            class="outline accounts-archived-btn"
            aria-expanded={showArchived}
            aria-controls="accounts-archived"
            onClick={() => {
              setShowArchived(!showArchived);
            }}
          >
            {showArchived ? t("accounts.hideArchived") : t("accounts.showArchived", { count: page.archived.length })}
          </button>
        )}
      </div>

      <div class="accounts-col-head" aria-hidden="true">
        <span class="col-90d">{t("accounts.col90Days")}</span>
        <span class="col-month">{t("accounts.colThisMonth")}</span>
        <span class="col-balance">{t("accounts.colBalance")}</span>
      </div>

      <div id="accounts-list" class="accounts-list">
        {page.groups.map((group) => (
          <section key={group.type} class="account-group" aria-labelledby={`accounts-group-${group.type}`} data-group={group.type}>
            <div class="account-group-head">
              <div class="account-group-title">
                <h3 id={`accounts-group-${group.type}`}>{t(`accounts.group.${group.type}`)}</h3>
                <span class="account-group-count">{group.accounts.length}</span>
              </div>
              <span class="account-group-total">{formatMoney(group.subtotalMinor, currency, language)}</span>
            </div>
            <ul class="account-rows">
              {group.accounts.map((account) => (
                <AccountRowLink key={account.id} account={account} currency={currency} />
              ))}
            </ul>
          </section>
        ))}

        {page.archived.length > 0 && showArchived && (
          <section class="account-archived-group" aria-labelledby="accounts-group-archived">
            <div class="account-group-head">
              <div class="account-group-title">
                <h3 id="accounts-group-archived">{t("accounts.archivedGroup")}</h3>
                <span class="account-group-count">{page.archived.length}</span>
              </div>
              <span class="account-group-total">{formatMoney(archivedTotal, currency, language)}</span>
            </div>
            <ul id="accounts-archived" class="account-rows archived">
              {page.archived.map((account) => (
                <AccountRowLink key={account.id} account={account} currency={currency} />
              ))}
            </ul>
          </section>
        )}
      </div>

      <div class="accounts-list-foot">
        <span class="accounts-foot-label">{t("accounts.netWorthLabel")}</span>
        <span class="accounts-foot-total">{formatMoney(page.netWorthMinor, currency, language)}</span>
      </div>
    </section>
  );
}

export function AccountsView({ client, currency }: { readonly client: ReportClient; readonly currency: string }) {
  const asked = route.value.params.range;
  const range: AccountRange = accountRanges.find((key) => key === asked) ?? defaultAccountRange;
  const today = todayLocal();
  const data = useKeepReady(useAsync(() => load(client, currency, range, today), [client, currency, range, today]), currency);
  const page = useAsync(() => loadAccountsPage(client, currency, today), [client, currency, today]);
  const theme = useChartTheme();
  const ready = data.status === "ready" ? data.value : null;
  const readyPage = page.status === "ready" ? page.value : null;
  const option = useMemo(() => (ready?.history ? netWorthOption(ready.history, currency, theme) : null), [ready, currency, theme]);
  const last = ready?.history?.[ready.history.length - 1];
  const change = ready?.history ? changeSummary(ready.history, currency, range) : null;
  const hasAccounts = ready !== null && (ready.balances.length > 0 || (readyPage !== null && readyPage.archived.length > 0));

  return (
    <div class="view-stack" id="accounts-view">
      <section class="card" aria-labelledby="accounts-heading">
        <ViewHead id="accounts-heading" icon="wallet" hue="blue">
          {t("accounts.heading")}
        </ViewHead>
        {data.status === "loading" && <p role="status">{t("views.loading")}</p>}
        {data.status === "error" && <p class="error">{t("views.error")}</p>}
        {ready !== null &&
          (last !== undefined && option !== null && ready.history !== null && change !== null ? (
            <>
              <div class="accounts-hero-bar">
                <div class="accounts-hero-left">
                  <span class="accounts-nw-label">{t("accounts.netWorthLabel")}</span>
                  <span id="accounts-summary" class="accounts-nw-value">
                    {formatMoney(last.balanceMinor, currency, language)}
                  </span>
                  <span id="accounts-change" class={`accounts-change ${change.tone}`}>
                    {change.text}
                  </span>
                </div>
                <div class="accounts-hero-right">
                  {readyPage !== null && (
                    <dl class="accounts-split">
                      <div class="accounts-stat-pill">
                        <dt>{t("accounts.assets")}</dt>
                        <dd id="accounts-assets">{formatMoney(readyPage.assetsMinor, currency, language)}</dd>
                      </div>
                      <div class="accounts-stat-pill">
                        <dt>{t("accounts.debts")}</dt>
                        <dd id="accounts-debts">
                          {readyPage.debtsMinor < 0n
                            ? `−${formatMoney(-readyPage.debtsMinor, currency, language)}`
                            : formatMoney(0n, currency, language)}
                        </dd>
                      </div>
                    </dl>
                  )}
                  <RangeSwitch range={range} />
                </div>
              </div>
              <Chart id="accounts-chart" option={option} label={t("accounts.netWorthChartLabel", { currency })} />
              {readyPage !== null && <WhereMoneyIs page={readyPage} currency={currency} />}
            </>
          ) : (
            <p id="accounts-empty">{t("accounts.noHistory", { currency })}</p>
          ))}
        {ready !== null && !hasAccounts && <p id="accounts-none">{t("accounts.noAccounts", { currency })}</p>}
      </section>

      {hasAccounts && readyPage !== null && <AccountsListCard page={readyPage} currency={currency} />}
    </div>
  );
}
