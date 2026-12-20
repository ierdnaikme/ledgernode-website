// One month of Spending by category, beside the chart: its total
// against the average month, each category against its own average over the range's other whole
// months with a thin share bar, steppers through the range, and the month's spending in Transactions.
import { Icon } from "../app/icons";
import { routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatMoney, formatMonth } from "../i18n/format";
import { t } from "../i18n/i18n";
import { RouteLink } from "./DashboardView";
import { ChangeChip, changeOf, changeText } from "./Figures";
import { addFilter, clearAll, toggleType } from "./filters";
import type { CategoryMonth } from "./spendingData";

/** The first and last day of a `YYYY-MM` month. */
function monthDays(month: string): readonly [string, string] {
  const [year, number] = month.split("-").map(Number);
  const last = new Date(Date.UTC(year ?? 1970, number ?? 1, 0)).getUTCDate();

  return [`${month}-01`, `${month}-${String(last).padStart(2, "0")}`];
}

export function SpendingMonth(props: {
  readonly month: string;
  readonly rows: readonly CategoryMonth[];
  readonly currency: string;
  /** The month is today's, so it is not whole yet. */
  readonly soFar: boolean;
  /** Whether the owner picked it (else it is the latest month, shown by default). */
  readonly picked: boolean;
  /** The range's average whole month, for the line under the total; null when there is none. */
  readonly averageMinor: bigint | null;
  readonly colourOf: (categoryId: string) => string;
  /** Step to the previous or next month of the range; null at either end. */
  readonly onPrevious: (() => void) | null;
  readonly onNext: (() => void) | null;
}) {
  const { month, rows, currency, soFar, picked, averageMinor, colourOf, onPrevious, onNext } = props;
  const total = rows.reduce((sum, row) => sum + row.amountMinor, 0n);
  const name = formatMonth(month, language);
  const money = (amount: bigint): string => formatMoney(amount, currency, language);
  // A whole month against the average month; a month in progress is not compared yet.
  const change = soFar || averageMinor === null || averageMinor <= 0n ? null : changeOf(total, averageMinor);
  const showMonth = (): void => {
    const [from, to] = monthDays(month);
    clearAll();
    toggleType("expense");
    addFilter({ field: "date", op: "between", values: [from, to] });
    addFilter({ field: "currency", op: "is", values: [currency] });
  };

  return (
    <section class="spending-month" id="spending-month" data-month={month} data-picked={picked ? "true" : "false"} aria-labelledby="spending-month-heading">
      <div class="spending-month-head">
        <h3 id="spending-month-heading">{soFar ? t("spending.month.soFar", { month: name }) : name}</h3>
        <button type="button" class="round-step" id="spending-month-prev" aria-label={t("dashboard.previousMonth")} title={t("dashboard.previousMonth")} disabled={onPrevious === null} onClick={() => onPrevious?.()}>
          <Icon name="chevron-left" size={15} />
        </button>
        <button type="button" class="round-step" id="spending-month-next" aria-label={t("dashboard.nextMonth")} title={t("dashboard.nextMonth")} disabled={onNext === null} onClick={() => onNext?.()}>
          <Icon name="chevron-right" size={15} />
        </button>
      </div>
      <div class="spending-month-sum">
        <p class="spending-month-total" id="spending-month-total">
          {money(total)}
        </p>
        {change !== null && averageMinor !== null && (
          <p class={`spending-month-vs ${change.kind}`} id="spending-month-vs">
            {change.kind === "usual"
              ? t("spending.month.vsUsual", { amount: money(averageMinor) })
              : t("spending.month.vsAverage", { change: changeText(change), amount: money(averageMinor) })}
          </p>
        )}
      </div>
      {rows.length === 0 ? (
        <p class="hint">{t("spending.month.none")}</p>
      ) : (
        <ul class="spending-month-rows" aria-label={t("spending.month.rows", { month: name })}>
          {rows.map((row) => {
            const share = total > 0n && row.amountMinor > 0n ? Number((row.amountMinor * 1000n) / total) / 10 : 0;
            const colour = colourOf(row.categoryId);

            return (
              <li key={row.categoryId} data-category-id={row.categoryId}>
                <span class="sm-line">
                  <span class="share-dot" style={{ background: colour }} aria-hidden="true" />
                  <span class="sm-name">{row.name}</span>
                  {row.averageMinor === null ? (
                    <ChangeChip current={row.amountMinor} previous={null} />
                  ) : (
                    <ChangeChip current={row.amountMinor} previous={row.averageMinor} title={t("spending.month.average", { amount: money(row.averageMinor) })} />
                  )}
                  <span class="sm-amount">{money(row.amountMinor)}</span>
                </span>
                <span class="sm-bar" aria-hidden="true">
                  <span style={{ width: `${String(share)}%`, background: colour }} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <RouteLink to={routeTo("transactions")} id="spending-month-transactions" class="dash-more" before={showMonth}>
        {t("spending.month.transactions")}
      </RouteLink>
    </section>
  );
}
