import { language } from "../i18n/current";
import { formatMonth } from "../i18n/format";
import { t } from "../i18n/i18n";
import { activeKey, last12Key, monthKey, type PeriodChoices, periodChoice, yearToDateKey } from "./period";

/** A labelled select of presets and of the months with data (newest first). */
export function PeriodPicker({
  choices,
  currency,
  inline = false,
}: {
  readonly choices: PeriodChoices;
  readonly currency: string;
  /** Compact inline variant for placement inside ViewHead's actions row. */
  readonly inline?: boolean;
}) {
  return (
    <div class={inline ? "field period-picker inline" : "field period-picker"}>
      <label for="period-select">{t("period.label")}</label>
      <select
        id="period-select"
        value={activeKey(choices, currency)}
        onChange={(event) => {
          periodChoice.value = { currency, key: event.currentTarget.value };
        }}
      >
        <option value={last12Key}>{t("period.last12")}</option>
        <option value={yearToDateKey}>{t("period.ytd")}</option>
        {choices.months.map((month) => (
          <option key={month} value={monthKey(month)}>
            {formatMonth(month, language)}
          </option>
        ))}
      </select>
    </div>
  );
}
