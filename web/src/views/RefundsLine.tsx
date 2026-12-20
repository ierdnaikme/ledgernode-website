import { language } from "../i18n/current";
import { formatMoney } from "../i18n/format";
import { type MessageKey, t } from "../i18n/i18n";
import type { Int } from "../reports/columns";

/**
 * Categories a treemap or Sankey cannot draw (net zero or negative, for example a refund-only
 * month) listed with their amounts so nothing is dropped silently. The message has an `{items}`
 * placeholder. Renders nothing for an empty list.
 */
export function RefundsLine(props: {
  readonly id: string;
  readonly message: MessageKey;
  readonly rows: readonly { readonly name: string; readonly amountMinor: Int }[];
  readonly currency: string;
}) {
  if (props.rows.length === 0) {
    return null;
  }

  return (
    <p id={props.id}>
      {t(props.message, {
        items: props.rows.map((row) => `${row.name} ${formatMoney(row.amountMinor, props.currency, language)}`).join(", "),
      })}
    </p>
  );
}
