import { language } from "../i18n/current";
import { formatMoney, formatMonth } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { AnchorMismatch } from "../mirror/anchors";
import type { ReportClient } from "../reports/run";
import { useAsync } from "../views/useAsync";

/** Which anchors a view depends on: Accounts on the balances, the spending views on categories. */
export type AnchorKind = AnchorMismatch["kind"];

interface Props {
  readonly client: ReportClient;
  readonly mismatches: readonly AnchorMismatch[];
  readonly kind: AnchorKind;
  /** Element id, per view. */
  readonly id: string;
}

async function names(client: ReportClient, table: "user_accounts" | "categories", ids: readonly string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (ids.length === 0) {
    return found;
  }
  const marks = ids.map(() => "?").join(",");
  const result = await client.query(`SELECT id, name FROM ${table} WHERE id IN (${marks})`, ids);
  for (const row of result.rows) {
    found.set(String(row[0]), String(row[1]));
  }

  return found;
}

function amount(minor: number | null, currency: string): string {
  return minor === null ? t("mismatch.none") : formatMoney(minor, currency, language);
}

/**
 * D4: when ln-web's own figures disagree with the anchors the phone computed, the view says so and
 * keeps its numbers visible. Each line names the account, or the category and month, with the
 * iPhone's figure and this browser's.
 */
export function MismatchBanner({ client, mismatches, kind, id }: Props) {
  const relevant = mismatches.filter((m) => m.kind === kind);
  const ids = relevant.map((m) => (m.kind === "account" ? m.accountId : m.categoryId));
  const named = useAsync(() => names(client, kind === "account" ? "user_accounts" : "categories", ids), [client, ids.join(",")]);
  if (relevant.length === 0) {
    return null;
  }
  const nameOf = (key: string): string => (named.status === "ready" ? (named.value.get(key) ?? key) : key);

  return (
    <div class="banner warn mismatch" role="alert" id={id}>
      <p>
        <strong>{t("mismatch.heading")}</strong>
      </p>
      <ul>
        {relevant.map((m) =>
          m.kind === "account" ? (
            <li key={`a:${m.accountId}`}>
              {t("mismatch.account", {
                name: nameOf(m.accountId),
                phone: m.expected === null ? t("mismatch.none") : amount(m.expected.balanceMinor, m.expected.currency),
                here: m.actual === null ? t("mismatch.none") : amount(m.actual.balanceMinor, m.actual.currency),
              })}
            </li>
          ) : (
            <li key={`c:${m.categoryId}:${m.currency}:${m.month}`}>
              {t("mismatch.category", {
                name: nameOf(m.categoryId),
                month: formatMonth(m.month, language),
                phone: amount(m.expected, m.currency),
                here: amount(m.actual, m.currency),
              })}
            </li>
          ),
        )}
      </ul>
    </div>
  );
}
