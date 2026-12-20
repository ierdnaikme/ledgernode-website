import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { language } from "../i18n/current";
import { formatMoney } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";
import type { YearOverYearAmounts } from "../reports/yearOverYear";
import { todayLocal } from "./filters";
import { effectiveTodayForMonth } from "./payeeDetailText";
import type { Period } from "./period";
import { useAsync } from "./useAsync";
import { changeOf, changeText, noteTexts, percentText, visibleRowLimit } from "./yearOverYearText";

function ChangeCell({ amounts, currency }: { readonly amounts: YearOverYearAmounts; readonly currency: string }) {
  const kind = changeOf(amounts).kind;
  const text = changeText(amounts, currency, language);
  const pct = percentText(amounts, language);

  return (
    <td class={`number nowrap yoy-change yoy-${kind}`}>
      {text}
      {pct !== null && ` · ${pct}`}
    </td>
  );
}

export function YearOverYear(props: {
  readonly client: ReportClient;
  readonly currency: string;
  readonly period: Period;
  readonly selectedID: string | null;
  readonly onSelect: (id: string, name: string) => void;
}) {
  const { client, currency, period, selectedID, onSelect } = props;
  const singleMonth = period.key.startsWith("month:") ? period.key.slice(6) : null;

  if (singleMonth === null) {
    return (
      <section id="yoy">
        <p id="yoy-month-only" class="yoy-note">
          {t("yoy.monthOnly")}
        </p>
      </section>
    );
  }

  return (
    <YearOverYearMonth
      client={client}
      currency={currency}
      month={singleMonth}
      selectedID={selectedID}
      onSelect={onSelect}
    />
  );
}

function YearOverYearMonth(props: {
  readonly client: ReportClient;
  readonly currency: string;
  readonly month: string;
  readonly selectedID: string | null;
  readonly onSelect: (id: string, name: string) => void;
}) {
  const { client, currency, month, selectedID, onSelect } = props;
  const today = effectiveTodayForMonth(month, todayLocal());
  const data = useAsync(
    () => runReport(client, "yearOverYear", { month, currency, today }),
    [client, currency, month, today],
  );
  const scope = `${currency}|${month}`;
  const [expandedScope, setExpandedScope] = useState<string | null>(null);
  const showAll = expandedScope === scope;
  const pendingFocus = useRef(false);
  const firstExtraRef = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    if (showAll && pendingFocus.current) {
      pendingFocus.current = false;
      firstExtraRef.current?.focus();
    }
  }, [showAll]);

  if (data.status === "loading") {
    return (
      <section id="yoy">
        <p role="status">{t("views.loading")}</p>
      </section>
    );
  }
  if (data.status === "error") {
    return (
      <section id="yoy">
        <p class="error">{t("views.error")}</p>
      </section>
    );
  }

  const snapshot = data.value;
  const notes = noteTexts(snapshot, language);
  const thisYear = snapshot.thisPeriod.month.slice(0, 4);
  const lastYear = snapshot.lastPeriod.month.slice(0, 4);
  const visible = showAll ? snapshot.rows : snapshot.rows.slice(0, visibleRowLimit);

  return (
    <section id="yoy" aria-labelledby="yoy-heading">
      <h3 id="yoy-heading">{notes.heading}</h3>
      {notes.sameDays !== null && (
        <p id="yoy-same-days" class="yoy-note">
          {notes.sameDays}
        </p>
      )}
      {notes.nothing !== null ? (
        <p id="yoy-nothing" class="yoy-note">
          {notes.nothing}
        </p>
      ) : (
        <>
          <table id="yoy-table" aria-labelledby="yoy-heading">
            <thead>
              <tr>
                <th scope="col">{t("yoy.category")}</th>
                <th scope="col" class="number nowrap">
                  {thisYear}
                </th>
                <th scope="col" class="number nowrap">
                  {lastYear}
                </th>
                <th scope="col" class="number nowrap">
                  {t("yoy.change")}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr id="yoy-total">
                <th scope="row">{t("yoy.total")}</th>
                <td class="number nowrap">{formatMoney(snapshot.total.thisPeriodMinor, currency, language)}</td>
                <td class="number nowrap">{formatMoney(snapshot.total.lastPeriodMinor, currency, language)}</td>
                <ChangeCell amounts={snapshot.total} currency={currency} />
              </tr>
              {visible.map((row, index) => (
                <tr key={row.categoryID} data-category-id={row.categoryID}>
                  <td>
                    <button
                      ref={index === visibleRowLimit ? firstExtraRef : null}
                      type="button"
                      class="yoy-category-button"
                      aria-pressed={row.categoryID === selectedID}
                      onClick={() => {
                        onSelect(row.categoryID, row.name);
                      }}
                    >
                      {row.name}
                    </button>
                  </td>
                  <td class="number nowrap">{formatMoney(row.thisPeriodMinor, currency, language)}</td>
                  <td class="number nowrap">{formatMoney(row.lastPeriodMinor, currency, language)}</td>
                  <ChangeCell amounts={row} currency={currency} />
                </tr>
              ))}
            </tbody>
          </table>
          {!showAll && snapshot.rows.length > visibleRowLimit && (
            <div>
              <button
                type="button"
                id="yoy-show-all"
                class="yoy-show-all"
                onClick={() => {
                  pendingFocus.current = true;
                  setExpandedScope(scope);
                }}
              >
                {t("yoy.showAll")}
              </button>
            </div>
          )}
          {notes.incomplete !== null && (
            <p id="yoy-note" class="yoy-note">
              {notes.incomplete}
            </p>
          )}
        </>
      )}
    </section>
  );
}
