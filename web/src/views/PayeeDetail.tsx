import type { EChartsOption } from "echarts";
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { routeTo } from "../app/route";
import { Icon } from "../app/icons";
import { language } from "../i18n/current";
import { formatDate, formatMoney, formatMonth } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { PayeeHistoryMonth } from "../reports/payeeSpending";
import type { PayeeTransaction } from "../reports/payeeTransactions";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import { addDays } from "../quick/words";
import { Chart } from "./Chart";
import { RouteLink } from "./DashboardView";
import { Avatar, FigureTiles } from "./Figures";
import { addFilter, clearAll, todayLocal } from "./filters";
import { chartNumber, formatWholeMoney } from "./money";
import { averageFootnote, effectiveTodayForMonth, showAverageRow, yearToDateTitle } from "./payeeDetailText";
import { paymentsText } from "./payeesData";
import type { ChartTheme } from "./theme";
import { useAsync } from "./useAsync";

/** How many of the newest payments the detail lists; the rest are a link away, in Transactions. */
export const latestPaymentCount = 5;

interface MonthBarDatum {
  readonly value: number;
  readonly monthLabel: string;
  readonly amountText: string;
  readonly payments: string;
  readonly itemStyle: { readonly color: string };
}

function isMonthBarDatum(data: unknown): data is MonthBarDatum {
  return typeof data === "object" && data !== null && "monthLabel" in data && typeof data.monthLabel === "string";
}

/**
 * Twelve monthly bars (P8): blue with the latest month in violet, rounded tops, each month's amount
 * above its bar and the average month as a dashed line.
 */
function monthlyBarsOption(
  months: readonly PayeeHistoryMonth[],
  averageMinor: bigint | null,
  currency: string,
  theme: ChartTheme,
): EChartsOption {
  const axisText = { color: theme.muted };
  const normalColor = theme.palette[4] ?? theme.palette[0] ?? theme.text;
  const emphasisColor = theme.palette[0] ?? theme.text;
  const lastIndex = months.length - 1;
  const data: MonthBarDatum[] = months.map((entry, index) => ({
    value: chartNumber(entry.netSpendingMinor),
    monthLabel: formatMonth(entry.month, language),
    amountText: formatMoney(entry.netSpendingMinor, currency, language),
    payments: paymentsText(entry.transactionCount, language),
    itemStyle: { color: index === lastIndex ? emphasisColor : normalColor },
  }));

  return {
    textStyle: { color: theme.text },
    grid: { left: 4, right: 4, top: 22, bottom: 4, containLabel: true },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "none" },
      renderMode: "richText", // avoid inline style="" HTML tooltip (CSP, T7)
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const item = Array.isArray(raw) ? raw[0] : raw;

        return isMonthBarDatum(item?.data)
          ? t("payees.tooltip", {
              name: item.data.monthLabel,
              amount: item.data.amountText,
              payments: item.data.payments,
            })
          : "";
      },
    },
    xAxis: {
      type: "category",
      data: months.map((entry) => entry.month),
      axisLine: { lineStyle: { color: theme.grid } },
      axisTick: { show: false },
      axisLabel: { ...axisText, formatter: (value: string) => formatMonth(value, language) },
    },
    yAxis: { type: "value", show: false },
    series: [
      {
        type: "bar",
        barMaxWidth: 36,
        itemStyle: { borderRadius: [6, 6, 0, 0] },
        label: {
          show: true,
          position: "top",
          color: theme.muted,
          fontSize: 10,
          fontWeight: 600,
          formatter: (params) => (typeof params.value === "number" && params.value !== 0 ? formatWholeMoney(params.value, currency, language) : ""),
        },
        data,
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

/** The newest payments first: by date, then by id, the reverse of the report's order. */
export function latestPayments(rows: readonly PayeeTransaction[], count: number): readonly PayeeTransaction[] {
  return [...rows].reverse().slice(0, count);
}

export function PayeeDetail(props: {
  readonly client: ReportClient;
  readonly currency: string;
  readonly payeeID: string;
  readonly payeeName: string;
  /** "Usually Groceries · paid every month", or null when neither is known. */
  readonly about: string | null;
  readonly endingMonth: string;
  readonly theme: ChartTheme;
}) {
  const { client, currency, payeeID, payeeName, about, endingMonth, theme } = props;
  const today = effectiveTodayForMonth(endingMonth, todayLocal());
  const loaded = useAsync(async () => {
    const history = await runReport(client, "payeeHistory", { payeeID, currency, endingMonth, today });
    const transactions = await runReport(client, "payeeTransactions", {
      payeeID,
      currency,
      startDate: history.startDate,
      endDateExclusive: history.endDateExclusive,
    });

    return { history, transactions };
  }, [client, currency, payeeID, endingMonth, today]);

  const option = useMemo(
    () =>
      loaded.status === "ready"
        ? monthlyBarsOption(
            loaded.value.history.months,
            loaded.value.history.averagePerMonthMinor === null ? null : BigInt(loaded.value.history.averagePerMonthMinor),
            currency,
            theme,
          )
        : null,
    [loaded, currency, theme],
  );

  const head = (see: ComponentChildren) => (
    <div class="pd-head">
      <Avatar name={payeeName} size="lg" />
      <div class="pd-title">
        <h3 id="payee-detail-heading">{payeeName}</h3>
        {about !== null && (
          <p class="pd-about" id="payee-detail-about">
            {about}
          </p>
        )}
      </div>
      {see}
    </div>
  );

  if (loaded.status === "loading") {
    return (
      <section id="payee-detail" aria-labelledby="payee-detail-heading">
        {head(null)}
        <p role="status">{t("views.loading")}</p>
      </section>
    );
  }
  if (loaded.status === "error" || option === null) {
    return (
      <section id="payee-detail" aria-labelledby="payee-detail-heading">
        {head(null)}
        <p class="error">{t("views.error")}</p>
      </section>
    );
  }

  const { history, transactions } = loaded.value;
  const firstMonth = history.months[0]?.month ?? endingMonth;
  const fromLabel = formatMonth(firstMonth, language);
  const toLabel = formatMonth(endingMonth, language);
  const footnote = averageFootnote(history, language);
  const latest = latestPayments(transactions, latestPaymentCount);
  const hasNote = latest.some((row) => row.note !== null);
  // Transactions, filtered to this payee over the twelve months the detail shows.
  const showPayee = (): void => {
    clearAll();
    addFilter({ field: "payee", op: "oneOf", values: [payeeID], labels: [payeeName] });
    addFilter({ field: "date", op: "between", values: [history.startDate, addDays(history.endDateExclusive, -1)] });
    addFilter({ field: "currency", op: "is", values: [currency] });
  };
  const money = (amount: Parameters<typeof formatMoney>[0]): string => formatMoney(amount, currency, language);

  return (
    <section id="payee-detail" class="payee-detail" aria-labelledby="payee-detail-heading">
      {head(
        <RouteLink to={routeTo("transactions")} id="payee-detail-see" class="cd-see" before={showPayee}>
          {t("payeeDetail.see")}
          <Icon name="arrow-right" size={16} />
        </RouteLink>,
      )}
      <FigureTiles
        figures={[
          { id: "payee-month", label: toLabel, value: money(history.selectedMonth.netSpendingMinor) },
          { id: "payee-ytd", label: yearToDateTitle(endingMonth), value: money(history.yearToDate.netSpendingMinor) },
          { id: "payee-twelve", label: t("payeeDetail.twelveMonths"), value: money(history.twelveMonths.netSpendingMinor) },
          ...(showAverageRow(history) && history.averagePerMonthMinor !== null
            ? [{ id: "payee-average", label: t("payeeDetail.average"), value: money(history.averagePerMonthMinor) }]
            : []),
        ]}
      />
      {footnote !== null && (
        <p class="payee-average-note" id="payee-average-note">
          {footnote}
        </p>
      )}
      <div class="cd-bars">
        <div class="cd-bars-head">
          <span>{t("payeeDetail.each", { from: fromLabel, to: toLabel })}</span>
          {history.averagePerMonthMinor !== null && (
            <span class="cd-avg-key">
              <span class="cd-dash" aria-hidden="true" />
              {t("categories.detail.averageKey", { amount: money(history.averagePerMonthMinor) })}
            </span>
          )}
        </div>
        <Chart
          id="payee-bars"
          option={option}
          label={t("payeeDetail.barsLabel", { payee: payeeName, currency, from: fromLabel, to: toLabel })}
        />
      </div>
      {latest.length > 0 && (
        <div class="pd-latest">
          <div class="table-wrap">
            <table id="payee-transactions" class="cd-table">
              <caption>{t("payeeDetail.latest")}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("categories.date")}</th>
                  <th scope="col">{t("payeeDetail.category")}</th>
                  {hasNote && <th scope="col">{t("categories.note")}</th>}
                  <th scope="col" class="number nowrap">
                    {t("categories.amount")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {latest.map((row) => (
                  <tr key={row.transactionID}>
                    <td class="nowrap cd-date">
                      {formatDate(row.date, language)}
                      {row.reportingDate !== null && row.reportingDate.slice(0, 7) !== row.date.slice(0, 7) && (
                        <span class="muted">
                          {" · "}
                          {t("transactions.countsInMonth", { month: formatMonth(row.reportingDate.slice(0, 7), language) })}
                        </span>
                      )}
                    </td>
                    <td>{row.isSplit ? t("payeeDetail.split") : (row.categoryName ?? "")}</td>
                    {hasNote && <td>{row.note ?? ""}</td>}
                    <td class="number nowrap pd-amount">{money(row.amountMinor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <RouteLink to={routeTo("transactions")} id="payee-transactions-all" class="pd-all" before={showPayee}>
            {transactions.length === 1 ? t("payeeDetail.allOne") : t("payeeDetail.all", { payments: paymentsText(transactions.length, language) })}
            <Icon name="arrow-right" size={15} />
          </RouteLink>
        </div>
      )}
    </section>
  );
}
