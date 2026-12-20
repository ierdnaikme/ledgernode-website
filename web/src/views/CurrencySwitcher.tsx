import { t } from "../i18n/i18n";
import { selectedCurrency } from "./currency";

/** Shown only when the data holds more than one currency. */
export function CurrencySwitcher({ currencies }: { readonly currencies: readonly string[] }) {
  if (currencies.length < 2) {
    return null;
  }

  return (
    <div class="field currency-switcher">
      <label for="currency-select">{t("currency.label")}</label>
      <select
        id="currency-select"
        value={selectedCurrency.value}
        onChange={(event) => {
          selectedCurrency.value = event.currentTarget.value;
        }}
      >
        {currencies.map((currency) => (
          <option key={currency} value={currency}>
            {currency}
          </option>
        ))}
      </select>
    </div>
  );
}
