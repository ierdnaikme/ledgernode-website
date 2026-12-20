// Spending heat table: its own card with the last six months by
// category as rounded heat cells, each category's average month, an inline SVG trend line, a total
// row, and the picked month's cells outlined.
import { language } from "../i18n/current";
import { formatMoney, formatMonth } from "../i18n/format";
import { t } from "../i18n/i18n";
import { roundedAverage } from "../reports/payeeSpending";
import type { HeatTableData } from "./spendingData";

/** Percentage of the category colour mixed into a positive cell's background, or null when unshaded. */
export function heatMix(value: bigint, maxMinor: bigint): number | null {
  if (value <= 0n || maxMinor <= 0n) {
    return null;
  }

  return Math.round(6 + (Number(value) / Number(maxMinor)) * 24);
}

/** The rounded cells (P5) carry twice heatMix's tint (12% to 60%), so a big month reads at a glance. */
const pillStrength = 2;

/** Inline SVG polyline points for a row's monthly values (attributes only, CSP-safe). */
export function trendPoints(values: readonly bigint[], width = 64, height = 22): string {
  if (values.length === 0) {
    return "";
  }
  const pad = 2;
  const nums = values.map((value) => Number(value));
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min;
  const y = (value: number): number => (span === 0 ? height / 2 : height - pad - ((value - min) / span) * (height - pad * 2));
  if (nums.length === 1) {
    const py = y(nums[0]!).toFixed(2);

    return `${pad.toFixed(2)},${py} ${(width - pad).toFixed(2)},${py}`;
  }
  const step = (width - pad * 2) / (nums.length - 1);

  return nums.map((value, index) => `${(pad + index * step).toFixed(2)},${y(value).toFixed(2)}`).join(" ");
}

function TrendLine({ values, colour, label }: { readonly values: readonly bigint[]; readonly colour?: string; readonly label: string }) {
  return (
    <svg
      class="heat-spark"
      viewBox="0 0 64 22"
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
      focusable="false"
      style={colour === undefined ? undefined : { color: colour }}
    >
      <polyline points={trendPoints(values)} fill="none" stroke="currentColor" stroke-width="1.75" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round" />
    </svg>
  );
}

export function HeatTable(props: {
  readonly table: HeatTableData;
  readonly currency: string;
  readonly picked: string | null;
  readonly soFar: string | null;
  readonly colourOf: (categoryId: string) => string;
  readonly onPickMonth: (month: string) => void;
}) {
  const { table, currency, picked, soFar, colourOf, onPickMonth } = props;
  if (table.months.length === 0 || table.rows.length === 0) {
    return null;
  }

  return (
    <section class="card heat-section" id="spending-heat" aria-labelledby="spending-heat-heading">
      <div class="section-head">
        <h3 id="spending-heat-heading">{t("spending.heat.heading", { count: String(table.months.length) })}</h3>
        <span class="section-head-sub">{t("spending.heat.sub")}</span>
      </div>
      <div class="table-wrap">
        <table class="heat-table" id="spending-heat-table">
          <thead>
            <tr>
              <th scope="col" class="heat-cat-col">
                {t("spending.heat.category")}
              </th>
              {table.months.map((month) => {
                const label = formatMonth(month, language);
                const isSoFar = month === soFar;

                return (
                  <th key={month} scope="col" class="num heat-month-col" data-month={month} data-picked={month === picked ? "true" : undefined}>
                    <button
                      type="button"
                      class="heat-month-btn"
                      aria-pressed={month === picked}
                      title={isSoFar ? t("spending.month.soFar", { month: label }) : undefined}
                      onClick={() => onPickMonth(month)}
                    >
                      {label}
                      {isSoFar && <span class="heat-sofar">{t("spending.heat.soFar")}</span>}
                    </button>
                  </th>
                );
              })}
              <th scope="col" class="num">
                {t("spending.heat.average")}
              </th>
              <th scope="col" class="heat-trend-col">
                {t("spending.heat.trend")}
              </th>
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row) => {
              const colour = colourOf(row.categoryId);

              return (
                <tr key={row.categoryId} data-category-id={row.categoryId}>
                  <th scope="row" class="heat-cat">
                    <span class="heat-cat-name">
                      <span class="share-dot" style={{ background: colour }} aria-hidden="true" />
                      <span>{row.name}</span>
                    </span>
                  </th>
                  {row.values.map((value, index) => {
                    const month = table.months[index] ?? "";
                    const mix = heatMix(value, row.maxMinor);
                    const classes = ["num", "heat-cell", value === 0n ? "heat-zero" : value < 0n ? "heat-neg" : ""].filter(Boolean).join(" ");

                    return (
                      <td key={month} class={classes} data-month={month} data-picked={month === picked ? "true" : undefined}>
                        <span class="heat-pill" style={mix === null ? undefined : { background: `color-mix(in srgb, ${colour} ${String(mix * pillStrength)}%, transparent)` }}>
                          {value === 0n ? "—" : formatMoney(value, currency, language)}
                        </span>
                      </td>
                    );
                  })}
                  <td class="num heat-row-average">{formatMoney(BigInt(roundedAverage(row.totalMinor, table.months.length)), currency, language)}</td>
                  <td class="heat-trend">
                    <TrendLine values={row.values} colour={colour} label={t("spending.heat.trendLabel", { name: row.name })} />
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr class="heat-total-row" id="spending-heat-total">
              <th scope="row">{t("spending.heat.total")}</th>
              {table.totals.map((total, index) => {
                const month = table.months[index] ?? "";

                return (
                  <td key={month} class="num" data-month={month} data-picked={month === picked ? "true" : undefined}>
                    {formatMoney(total, currency, language)}
                  </td>
                );
              })}
              <td class="num heat-grand-average" id="spending-heat-average">
                {formatMoney(BigInt(roundedAverage(table.grandTotalMinor, table.months.length)), currency, language)}
              </td>
              <td class="heat-trend">
                <TrendLine values={table.totals} label={t("spending.heat.trendTotalLabel")} />
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
