// The currency every view shows. App-level state: the switcher sets it, the views read it.
// No conversion anywhere (D4, ADR 0019): each view is per currency.
import { signal } from "@preact/signals";

export const selectedCurrency = signal("");
