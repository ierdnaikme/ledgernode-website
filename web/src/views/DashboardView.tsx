// The Dashboard, the default page: one month at a glance for the
// chosen currency. Header bar with month stepper above four standalone stat cards, then the 2-column
// spending-pace chart & attention card, 3-column Top categories / Top payees / Accounts cards, and a
// full-width Recent transactions table. The month comes from the route (`#/dashboard?month=YYYY-MM`),
// so an ingest that remounts the view keeps it (trap T7).
import type { ComponentChildren } from "preact";
import type { EChartsOption } from "echarts";
import { useMemo } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { Icon } from "../app/icons";
import { formatRoute, openRoute, type Route, route, routeTo } from "../app/route";
import { staleDays, syncedAt } from "../app/SyncLine";
import { queryOf } from "../entry/choices";
import { language } from "../i18n/current";
import { formatDate, formatMoney, formatMonth, formatPercent } from "../i18n/format";
import { type MessageKey, t } from "../i18n/i18n";
import type { SyncState } from "../net/sync";
import type { ReportClient } from "../reports/run";
import { loadReview, reasonTitle } from "../review/reviewData";
import { accountHue, accountIcon } from "./accountsData";
import { Chart } from "./Chart";
import { addMonths, type Dashboard, daysIn, loadDashboard } from "./dashboardData";
import { Avatar, ChangeChip, FigureTiles, signedMoney } from "./Figures";
import { clearAll, todayLocal } from "./filters";
import { chartNumber, formatAxisMoney } from "./money";
import { paymentsText } from "./payeesData";
import { type ChartTheme, useChartTheme } from "./theme";
import { useAsync, useKeepReady } from "./useAsync";
import { waitingOpen } from "./WaitingPanel";

const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

function formatShortMonthDay(isoMonth: string, dayOfMonth: number, locale: string): string {
  let formatter = dayFormatters.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
    dayFormatters.set(locale, formatter);
  }
  const year = Number(isoMonth.slice(0, 4));
  const month = Number(isoMonth.slice(5, 7));

  return formatter.format(new Date(Date.UTC(year, month - 1, dayOfMonth)));
}

function formatShortDate(isoDate: string, locale: string): string {
  return formatShortMonthDay(isoDate.slice(0, 7), Number(isoDate.slice(8, 10)), locale);
}

function share(part: bigint, whole: bigint): number {
  return whole > 0n ? Number((part * 10_000n) / whole) / 10_000 : 0;
}

/** "€12.00 more than by this day in Sep 2026", or "… than in Sep 2026" for a complete month. */
function spentComparison(data: Dashboard, currency: string): string {
  const { spentMinor, spentSameDayLastMonthMinor } = data.figures;
  const month = formatMonth(addMonths(data.choice.month, -1), language);
  const difference = spentMinor - spentSameDayLastMonthMinor;
  const amount = formatMoney(difference < 0n ? -difference : difference, currency, language);
  if (data.choice.current) {
    return difference > 0n
      ? t("dashboard.spentMoreByDay", { amount, month })
      : difference < 0n
        ? t("dashboard.spentLessByDay", { amount, month })
        : t("dashboard.spentSameByDay", { month });
  }

  return difference > 0n
    ? t("dashboard.spentMoreThan", { amount, month })
    : difference < 0n
      ? t("dashboard.spentLessThan", { amount, month })
      : t("dashboard.spentSameAs", { month });
}

function spendingOption(data: Dashboard, currency: string, theme: ChartTheme): EChartsOption {
  const month = data.choice.month;
  const previous = addMonths(month, -1);
  const length = Math.max(daysIn(month), daysIn(previous));
  const monthDays = daysIn(month);
  const labels = Array.from({ length }, (_, i) => (i < monthDays ? formatShortMonthDay(month, i + 1, language) : String(i + 1)));
  const thisName = formatMonth(month, language);
  const previousName = formatMonth(previous, language);
  const thisColour = theme.palette[0] ?? theme.text;
  const axisText = { color: theme.muted };
  const thisValues = data.spendingByDay.map(chartNumber);
  const lastIndex = thisValues.length - 1;
  const lastValue = lastIndex >= 0 ? thisValues[lastIndex] : undefined;

  return {
    textStyle: { color: theme.text },
    grid: { left: 8, right: 18, top: 16, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      renderMode: "richText", // the HTML tooltip would write inline style="" markup, which the CSP forbids
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const items = Array.isArray(raw) ? raw : [raw];
        const dayName = items[0]?.name;
        if (typeof dayName !== "string") {
          return "";
        }
        const lines = items
          .filter((item) => typeof item.value === "number")
          .map((item) => `${item.seriesName ?? ""}: ${formatMoney(item.value as number, currency, language)}`);

        return [dayName, ...lines].join("\n");
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: theme.grid } },
      axisTick: { show: false },
      axisLabel: {
        ...axisText,
        interval: (index: number) => index % 7 === 0,
      },
    },
    yAxis: {
      type: "value",
      splitLine: { lineStyle: { color: theme.grid } },
      axisLabel: { ...axisText, formatter: (value: number) => formatAxisMoney(value, currency, language) },
    },
    series: [
      {
        type: "line",
        name: previousName,
        symbol: "none",
        lineStyle: { color: theme.muted, type: "dashed", width: 2 },
        itemStyle: { color: theme.muted },
        data: data.previousByDay.map(chartNumber),
      },
      {
        type: "line",
        name: thisName,
        symbol: "none",
        lineStyle: { color: thisColour, width: 2.5 },
        itemStyle: { color: thisColour },
        areaStyle: { color: thisColour, opacity: 0.08 },
        data: thisValues,
        ...(lastValue !== undefined
          ? {
              markPoint: {
                silent: true,
                symbol: "circle",
                symbolSize: 9,
                itemStyle: { color: theme.surface, borderColor: thisColour, borderWidth: 2.5 },
                label: { show: false },
                data: [{ name: thisName, coord: [lastIndex, lastValue] }],
              },
            }
          : {}),
        // The current month is "so far": a vertical dotted marker at today.
        ...(data.choice.current
          ? {
              markLine: {
                silent: true,
                symbol: "none",
                label: { formatter: t("dashboard.today"), color: theme.muted, position: "insideEndTop" },
                lineStyle: { color: theme.muted, type: "dotted" as const, width: 1.25 },
                data: [{ xAxis: Math.max(0, data.window.lastDay - 1) }],
              },
            }
          : {}),
      },
    ],
  };
}

function NetWorthSparkline({ values, label }: { readonly values: readonly bigint[]; readonly label: string }) {
  if (values.length < 2) {
    return null;
  }
  const nums = values.map((v) => Number(v));
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min;
  const width = 200;
  const height = 36;
  const pad = span === 0 ? 0 : span * 0.12;
  const lo = min - pad;
  const hi = max + pad;
  const range = hi - lo;
  const x = (i: number): number => (i / (nums.length - 1)) * width;
  const y = (v: number): number => (range === 0 ? height / 2 : height - 2 - ((v - lo) / range) * (height - 4));
  const line = nums.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  const area = `${line} L ${String(width)} ${String(height)} L 0 ${String(height)} Z`;

  return (
    <svg class="dash-nw-spark hue-blue" viewBox={`0 0 ${String(width)} ${String(height)}`} preserveAspectRatio="none" role="img" aria-label={label} focusable="false">
      <path class="dash-nw-area" d={area} />
      <path class="dash-nw-line" d={line} fill="none" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
    </svg>
  );
}

function MonthStepper({ data }: { readonly data: Dashboard }) {
  const { months, month, current } = data.choice;
  const at = months.indexOf(month);
  const older = months[at + 1];
  const newer = at > 0 ? months[at - 1] : undefined;
  const go = (next: string | undefined): void => {
    if (next !== undefined) {
      openRoute(routeTo("dashboard", { month: next }), { replace: true });
    }
  };
  const label = current ? t("dashboard.soFar", { month: formatMonth(month, language) }) : formatMonth(month, language);

  return (
    <div class="month-stepper" role="group" aria-label={t("dashboard.monthLabel")}>
      <button
        type="button"
        id="dashboard-prev"
        class="icon-button"
        disabled={older === undefined}
        aria-label={t("dashboard.previousMonth")}
        title={t("dashboard.previousMonth")}
        onClick={() => {
          go(older);
        }}
      >
        <Icon name="chevron-left" size={18} />
      </button>
      <span id="dashboard-month" class="month-stepper-label" aria-live="polite">
        {label}
      </span>
      <button
        type="button"
        id="dashboard-next"
        class="icon-button"
        disabled={newer === undefined}
        aria-label={t("dashboard.nextMonth")}
        title={t("dashboard.nextMonth")}
        onClick={() => {
          go(newer);
        }}
      >
        <Icon name="chevron-right" size={18} />
      </button>
    </div>
  );
}

function Figures({ data, currency }: { readonly data: Dashboard; readonly currency: string }) {
  const f = data.figures;
  const shownMonth = formatMonth(data.choice.month, language);
  const previousMonth = formatMonth(addMonths(data.choice.month, -1), language);
  const spentFraction = share(f.spentMinor, f.spentLastMonthMinor);
  const spentDiff = f.spentMinor - f.spentSameDayLastMonthMinor;
  const nwChangeAbs = f.netWorthChangeMinor < 0n ? -f.netWorthChangeMinor : f.netWorthChangeMinor;
  const nwNote =
    f.netWorthChangeMinor > 0n
      ? t("dashboard.netWorthUp", { amount: formatMoney(nwChangeAbs, currency, language), month: previousMonth })
      : f.netWorthChangeMinor < 0n
        ? t("dashboard.netWorthDown", { amount: formatMoney(nwChangeAbs, currency, language), month: previousMonth })
        : t("dashboard.netWorthSame", { month: previousMonth });

  return (
    <FigureTiles
      id="dashboard-figures"
      standalone
      figures={[
        {
          id: "dashboard-networth",
          icon: "wallet",
          iconHue: "blue",
          href: formatRoute(routeTo("accounts")),
          onNavigate: () => {
            openRoute(routeTo("accounts"));
          },
          label: t("dashboard.netWorth"),
          value: formatMoney(f.netWorthMinor, currency, language),
          note: nwNote,
          noteClass: f.netWorthChangeMinor > 0n ? "pos" : f.netWorthChangeMinor < 0n ? "neg" : undefined,
          extra: <NetWorthSparkline values={data.netWorthTrend} label={t("dashboard.netWorthSparkLabel", { month: shownMonth })} />,
        },
        {
          id: "dashboard-spent",
          icon: "bars",
          iconHue: "rose",
          label: t("dashboard.spentIn", { month: shownMonth }),
          value: formatMoney(f.spentMinor, currency, language),
          note: <span id="dashboard-spent-note">{spentComparison(data, currency)}</span>,
          noteClass: spentDiff < 0n ? "pos" : spentDiff > 0n ? "warn" : undefined,
          extra:
            f.spentLastMonthMinor > 0n ? (
              <div class="dash-spent-progress">
                <span
                  class="figure-bar"
                  role="img"
                  aria-label={t("dashboard.spentBar", { percent: formatPercent(spentFraction, language), month: previousMonth })}
                >
                  <span class={spentFraction > 1 ? "figure-bar-fill over" : "figure-bar-fill rose"} style={{ width: `${String(Math.min(1, spentFraction) * 100)}%` }} />
                </span>
                <span class="dash-spent-caption">{t("dashboard.spentBar", { percent: formatPercent(spentFraction, language), month: previousMonth })}</span>
              </div>
            ) : undefined,
        },
        {
          id: "dashboard-income",
          icon: "trend",
          iconHue: "green",
          label: t("dashboard.incomeIn", { month: shownMonth }),
          value: formatMoney(f.incomeMinor, currency, language),
          note:
            f.largestSource === null
              ? t("dashboard.noIncome")
              : t("dashboard.incomeFrom", { payments: paymentsText(f.incomeCount, language), source: f.largestSource.name }),
        },
        {
          id: "dashboard-leftover",
          icon: "arrow-up",
          iconHue: "teal",
          label: t("dashboard.leftOver"),
          value: signedMoney(f.leftOverMinor, currency),
          note: f.leftOverShare === null ? undefined : t("dashboard.leftOverShare", { percent: formatPercent(f.leftOverShare, language) }),
          noteClass: f.leftOverMinor > 0n ? "pos" : f.leftOverMinor < 0n ? "neg" : undefined,
        },
      ]}
    />
  );
}

/** A link to a route: a real address (middle-click, copy), opened in place on a plain click. */
export function RouteLink({ to, id, class: className, children, before, data }: {
  readonly to: Route;
  readonly id?: string;
  readonly class?: string;
  readonly children: ComponentChildren;
  /** Run before the route opens, such as clearing the Transactions filters. */
  readonly before?: () => void;
  readonly data?: Readonly<Record<string, string>>;
}) {
  const dataAttributes = Object.fromEntries(Object.entries(data ?? {}).map(([key, value]) => [`data-${key}`, value]));

  return (
    <a
      href={formatRoute(to)}
      id={id}
      class={className}
      {...dataAttributes}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        event.preventDefault();
        before?.();
        openRoute(to);
      }}
    >
      {children}
    </a>
  );
}

/** What the attention card needs from the app: the same counts the sidebar and the sync line show. */
export interface Attention {
  /** Needs review is offered (minor 3 with both kinds accepted, trap T8). */
  readonly reviewOffered: boolean;
  /** Flagged transactions that nothing from this browser waits on: the sidebar's count. */
  readonly needing: number;
  /** Entries on their way to, or with, the phone: the sync line's count. */
  readonly waiting: number;
  readonly sync: SyncState;
}

function PaceCard({ data, currency, option }: { readonly data: Dashboard; readonly currency: string; readonly option: EChartsOption }) {
  const thisMonth = formatMonth(data.choice.month, language);
  const previousMonth = formatMonth(addMonths(data.choice.month, -1), language);
  const amount = formatMoney(data.figures.spentMinor, currency, language);
  const comparison = spentComparison(data, currency);
  const callout = data.choice.current
    ? t("dashboard.paceCalloutSoFar", { amount, month: thisMonth, comparison })
    : t("dashboard.paceCallout", { amount, month: thisMonth, comparison });

  return (
    <section class="card dash-pace" aria-labelledby="dashboard-chart-heading">
      <div class="card-head">
        <span class="tile hue-rose">
          <Icon name="trend" size={20} />
        </span>
        <h3 id="dashboard-chart-heading" class="dash-section-title">
          {data.choice.current ? t("dashboard.spendingSoFar") : t("dashboard.spendingIn", { month: thisMonth })}
        </h3>
        <div class="card-head-actions dash-legend" aria-hidden="true">
          <span class="dash-legend-item">
            <span class="dash-legend-line current" />
            {thisMonth}
          </span>
          <span class="dash-legend-item">
            <span class="dash-legend-line previous" />
            {previousMonth}
          </span>
        </div>
      </div>
      <p class="summary hue-rose dash-callout">{callout}</p>
      <Chart
        id="dashboard-chart"
        option={option}
        label={t("dashboard.chartLabel", { month: thisMonth, previous: previousMonth, currency })}
      />
    </section>
  );
}

function AttentionCard({ client, attention }: { readonly client: ReportClient; readonly attention: Attention }) {
  const groups = useAsync(
    () => (attention.reviewOffered ? loadReview(queryOf(client)) : Promise.resolve([])),
    [client, attention.reviewOffered],
  );
  const reasons = groups.status === "ready" ? groups.value.slice(0, 2).map((group) => reasonTitle(group.reason)) : [];
  const loaded = attention.sync.loaded;
  const days = loaded === undefined ? null : staleDays(loaded.createdAtMs);
  const stale = days !== null || attention.sync.offline;
  const showReview = attention.reviewOffered && attention.needing > 0;
  const syncedText =
    loaded === undefined
      ? ""
      : days === null
        ? t("dashboard.syncedSub", { time: syncedAt(loaded.createdAtMs, loaded.interfaceLanguage) })
        : t("dashboard.syncedStaleSub", {
            time: syncedAt(loaded.createdAtMs, loaded.interfaceLanguage),
            age: days === 1 ? t("sync.age.day") : t("sync.age.days", { count: days }),
          });

  return (
    <section class="card dash-attention" id="dashboard-attention" aria-labelledby="dashboard-attention-heading">
      <div class="card-head">
        <span class="tile hue-amber">
          <Icon name="flag" size={20} />
        </span>
        <h3 id="dashboard-attention-heading" class="dash-section-title">
          {t("dashboard.attention")}
        </h3>
      </div>
      <ul class="dash-attn-list">
        {showReview && (
          <li>
            <RouteLink to={routeTo("review")} id="dashboard-review" class="dash-attn-row warn">
              <span class="dash-attn-badge hue-rose">{attention.needing}</span>
              <span class="dash-main">
                <span class="dash-name">{attention.needing === 1 ? t("dashboard.reviewOne") : t("dashboard.reviewOther")}</span>
                {reasons.length > 0 && <span class="dash-sub">{reasons.join(" · ")}</span>}
              </span>
              <Icon name="chevron-right" size={16} />
            </RouteLink>
          </li>
        )}
        {attention.waiting > 0 && (
          <li>
            <RouteLink
              to={routeTo("transactions")}
              id="dashboard-waiting"
              class="dash-attn-row"
              before={() => {
                waitingOpen.value = true;
              }}
            >
              <span class="dash-attn-badge hue-indigo" aria-hidden="true">
                <Icon name="clock" size={16} />
              </span>
              <span class="dash-main">
                <span class="dash-name">{attention.waiting === 1 ? t("sync.waiting.one") : t("sync.waiting.other", { count: attention.waiting })}</span>
              </span>
              <Icon name="chevron-right" size={16} />
            </RouteLink>
          </li>
        )}
        {loaded !== undefined && (
          <li class="dash-attn-row static" id="dashboard-sync" data-stale={stale ? "true" : undefined}>
            <span class={stale ? "dash-attn-badge warn" : "dash-attn-badge ok"} aria-hidden="true">
              <Icon name={stale ? "alert" : "check"} size={16} />
            </span>
            <span class="dash-main">
              <span class="dash-name">{stale ? t("dashboard.syncStale") : t("dashboard.syncUpToDate")}</span>
              <span class="dash-sub">{syncedText}</span>
            </span>
          </li>
        )}
      </ul>
    </section>
  );
}

function DashCard({ id, title, children, more }: { readonly id: string; readonly title: MessageKey; readonly children: ComponentChildren; readonly more?: ComponentChildren }) {
  return (
    <section class="card dash-card" id={id} aria-labelledby={`${id}-heading`}>
      <div class="dash-card-head">
        <h3 id={`${id}-heading`}>{t(title)}</h3>
        {more}
      </div>
      {children}
    </section>
  );
}

function TopCategories({ data, currency }: { readonly data: Dashboard; readonly currency: string }) {
  const maxSpent = data.topCategories.reduce((max, item) => (item.spentMinor > max ? item.spentMinor : max), 0n);

  return (
    <DashCard
      id="dashboard-categories"
      title="dashboard.topCategories"
      more={
        <RouteLink to={routeTo("categories")} class="dash-more">
          {t("dashboard.allCategories")}
        </RouteLink>
      }
    >
      {data.topCategories.length === 0 ? (
        <p class="dash-empty">{t("dashboard.noSpending")}</p>
      ) : (
        <ul class="dash-list dash-cat-list">
          {data.topCategories.map((category) => {
            const width = maxSpent > 0n ? Math.max(3, share(category.spentMinor, maxSpent) * 100) : 0;

            return (
              <li key={category.categoryID}>
                <RouteLink to={routeTo("categories", { category: category.categoryID })} class="dash-cat-row" data={{ "category-id": category.categoryID }}>
                  <span class="dash-cat-top">
                    <span class={category.tint === null ? "dot" : `dot tint-${category.tint}`} aria-hidden="true" />
                    <span class="dash-name">{category.name}</span>
                    <ChangeChip current={category.spentMinor} previous={category.averageMinor} title={t("dashboard.versusAverage")} />
                    <span class="dash-amount">{formatMoney(category.spentMinor, currency, language)}</span>
                  </span>
                  <span class="dash-cat-track" aria-hidden="true">
                    <span class={category.tint === null ? "dash-cat-fill" : `dash-cat-fill tint-${category.tint}`} style={{ width: `${width.toFixed(1)}%` }} />
                  </span>
                </RouteLink>
              </li>
            );
          })}
        </ul>
      )}
    </DashCard>
  );
}

function TopPayees({ data, currency }: { readonly data: Dashboard; readonly currency: string }) {
  return (
    <DashCard
      id="dashboard-payees"
      title="dashboard.topPayees"
      more={
        <RouteLink to={routeTo("payees")} class="dash-more">
          {t("dashboard.allPayees")}
        </RouteLink>
      }
    >
      {data.topPayees.length === 0 ? (
        <p class="dash-empty">{t("dashboard.noSpending")}</p>
      ) : (
        <ul class="dash-list">
          {data.topPayees.map((payee) => {
            const count = paymentsText(payee.transactionCount, language);
            const sub = payee.usualCategory === null ? count : `${payee.usualCategory} · ${count}`;

            return (
              <li key={payee.payeeID}>
                <RouteLink to={routeTo("payees", { payee: payee.payeeID })} class="dash-row" data={{ "payee-id": payee.payeeID }}>
                  <Avatar name={payee.name} />
                  <span class="dash-main">
                    <span class="dash-name">{payee.name}</span>
                    <span class="dash-sub">{sub}</span>
                  </span>
                  <span class="dash-amount">{formatMoney(payee.spentMinor, currency, language)}</span>
                </RouteLink>
              </li>
            );
          })}
        </ul>
      )}
    </DashCard>
  );
}

function AccountsCard({ data, currency }: { readonly data: Dashboard; readonly currency: string }) {
  return (
    <DashCard
      id="dashboard-accounts"
      title="dashboard.accounts"
      more={
        <RouteLink to={routeTo("accounts")} id="dashboard-all-accounts" class="dash-more">
          {t("dashboard.allAccounts")}
        </RouteLink>
      }
    >
      <ul class="dash-list">
        {data.accounts.map((account) => {
          const typeName = t(`accounts.type.${account.type}` as MessageKey);

          return (
            <li key={account.id}>
              <RouteLink to={routeTo("transactions", { account: account.id })} class="dash-row" data={{ "account-id": account.id }}>
                <span class={`tile circle dash-acc-tile hue-${accountHue[account.type]}`} aria-hidden="true">
                  <Icon name={accountIcon[account.type]} size={16} />
                </span>
                <span class="dash-main">
                  <span class="dash-name">{account.name}</span>
                  <span class="dash-sub">{account.isDefault === true ? t("dashboard.accountDefault", { type: typeName }) : typeName}</span>
                </span>
                <span class={account.balanceMinor < 0n ? "dash-amount neg" : "dash-amount"}>{formatMoney(account.balanceMinor, currency, language)}</span>
              </RouteLink>
            </li>
          );
        })}
      </ul>
      {data.moreAccounts > 0 && (
        <RouteLink to={routeTo("accounts")} class="dash-more-foot">
          {data.moreAccounts === 1 ? t("dashboard.moreAccounts.one") : t("dashboard.moreAccounts.other", { count: data.moreAccounts })}
        </RouteLink>
      )}
    </DashCard>
  );
}

function RecentCard({ data }: { readonly data: Dashboard }) {
  return (
    <section class="card dash-recent" id="dashboard-recent" aria-labelledby="dashboard-recent-heading">
      <div class="card-head">
        <span class="tile hue-indigo">
          <Icon name="list" size={20} />
        </span>
        <h3 id="dashboard-recent-heading" class="dash-section-title">
          {t("dashboard.recent")}
        </h3>
        <div class="card-head-actions">
          <RouteLink to={routeTo("transactions")} id="dashboard-all-transactions" class="dash-more" before={clearAll}>
            {t("dashboard.allTransactions")}
          </RouteLink>
        </div>
      </div>
      {data.recent.length === 0 ? (
        <p class="dash-empty">{t("dashboard.noTransactions")}</p>
      ) : (
        <div class="table-wrap">
          <table class="dash-recent-table">
            <thead>
              <tr>
                <th scope="col" class="col-recent-date">{t("dashboard.colDate")}</th>
                <th scope="col" class="col-recent-payee">{t("dashboard.colPayee")}</th>
                <th scope="col" class="col-recent-category">{t("dashboard.colCategory")}</th>
                <th scope="col" class="col-recent-account">{t("dashboard.colAccount")}</th>
                <th scope="col" class="number col-recent-amount">{t("dashboard.colAmount")}</th>
              </tr>
            </thead>
            <tbody>
              {data.recent.map((row) => {
                const isTransfer = row.type === "transfer";
                const minor = BigInt(row.signedMinor);
                const payee = isTransfer ? (row.payeeName ?? t("dashboard.transfer")) : (row.payeeName ?? row.categoryName ?? t("dashboard.noPayee"));
                const category = isTransfer ? t("dashboard.transfer") : row.isSplit ? t("dashboard.split") : (row.categoryName ?? "—");
                const account = isTransfer && row.toAccountName !== null ? `${row.accountName} → ${row.toAccountName}` : row.accountName;
                const amountText = isTransfer
                  ? formatMoney(minor < 0n ? -minor : minor, row.currency, language)
                  : signedMoney(minor, row.currency);
                const amountClass = isTransfer ? "number muted dash-recent-amount" : minor > 0n ? "number dash-recent-amount pos" : "number dash-recent-amount";

                return (
                  <tr key={row.id} data-transaction-id={row.id}>
                    <td class="muted nowrap" title={formatDate(row.date, language)}>
                      {formatShortDate(row.date, language)}
                    </td>
                    <td class="dash-recent-payee">{payee}</td>
                    <td class={isTransfer ? "muted" : undefined}>{category}</td>
                    <td>{account}</td>
                    <td class={amountClass}>{amountText}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function DashboardView({ client, currency, attention }: { readonly client: ReportClient; readonly currency: string; readonly attention: Attention }) {
  const asked = route.value.params.month;
  const requested = asked !== undefined && monthPattern.test(asked) ? asked : null;
  const today = todayLocal();
  const data = useKeepReady(useAsync(() => loadDashboard(client, currency, today, requested), [client, currency, today, requested]), currency);
  const theme = useChartTheme();
  const ready = data.status === "ready" ? data.value : null;
  const option = useMemo(() => (ready === null ? null : spendingOption(ready, currency, theme)), [ready, currency, theme]);

  return (
    <div class="view-stack" id="dashboard-view">
      <ViewHead id="dashboard-heading" icon="dashboard" hue="violet" actions={ready === null ? undefined : <MonthStepper data={ready} />}>
        {t("dashboard.heading")}
      </ViewHead>
      {data.status === "loading" && (
        <section class="card">
          <p role="status">{t("views.loading")}</p>
        </section>
      )}
      {data.status === "error" && (
        <section class="card">
          <p class="error">{t("views.error")}</p>
        </section>
      )}
      {data.status === "ready" &&
        (ready === null || option === null ? (
          <>
            <section class="card">
              <p id="dashboard-empty">{t("dashboard.empty", { currency })}</p>
            </section>
            <AttentionCard client={client} attention={attention} />
          </>
        ) : (
          <>
            {ready.choice.fallback && (
              <p class="dashboard-fallback" id="dashboard-fallback">
                {t("dashboard.fallback", { current: formatMonth(today.slice(0, 7), language), shown: formatMonth(ready.choice.month, language) })}
              </p>
            )}
            <Figures data={ready} currency={currency} />
            <div class="dashboard-row2">
              <PaceCard data={ready} currency={currency} option={option} />
              <AttentionCard client={client} attention={attention} />
            </div>
            <div class="dashboard-row3">
              <TopCategories data={ready} currency={currency} />
              <TopPayees data={ready} currency={currency} />
              <AccountsCard data={ready} currency={currency} />
            </div>
            <RecentCard data={ready} />
          </>
        ))}
    </div>
  );
}
