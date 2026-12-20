// The header of Transactions filtered to one account:
// a right-aligned breadcrumb back to Accounts above a separate tinted full-width Account card
// showing the solid account-type icon tile, name & subtitle, Balance, "<Month> so far" in/out,
// and the 90-day sparkline on the far right.
import { Icon } from "../app/icons";
import { routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatDate, formatMoney, formatMonth } from "../i18n/format";
import { t } from "../i18n/i18n";
import { dataRevision } from "../net/sync";
import type { ReportClient } from "../reports/run";
import { accountHue, accountIcon, lineDays, loadAccountSummary } from "./accountsData";
import { Sparkline } from "./AccountsView";
import { RouteLink } from "./DashboardView";
import { todayLocal } from "./filters";
import { useAsync } from "./useAsync";

export function AccountHeader({ client, accountId }: { readonly client: ReportClient; readonly accountId: string }) {
  const today = todayLocal();
  const revision = dataRevision.value;
  const loaded = useAsync(() => loadAccountSummary(client, accountId, today), [client, accountId, today, revision]);
  if (loaded.status !== "ready" || loaded.value === null) {
    return null;
  }
  const account = loaded.value;
  const first = account.line[0]?.balanceMinor ?? account.balanceMinor;
  const hue = account.archived ? "slate" : accountHue[account.type];
  const icon = account.archived ? "archive" : accountIcon[account.type];
  const subtitleParts = [
    account.archived ? t("accounts.archivedType") : t(`accounts.type.${account.type}`),
    ...(account.isDefault ? [t("transactions.account.defaultAccount")] : []),
    account.lastDate === null ? t("accounts.noTransactions") : t("accounts.lastDate", { date: formatDate(account.lastDate, language) }),
  ];

  return (
    <div class="account-header-wrap">
      <nav class="breadcrumb account-breadcrumb" id="accounts-breadcrumb" aria-label={t("transactions.account.breadcrumb")}>
        <RouteLink to={routeTo("accounts")} id="account-header-back">
          <Icon name="chevron-left" size={15} />
          <span>{t("nav.accounts")}</span>
        </RouteLink>
        <span class="breadcrumb-sep" aria-hidden="true">/</span>
        <span class="breadcrumb-current" aria-current="page">
          {account.name}
        </span>
      </nav>
      <section class={`account-header hue-${hue}`} id="account-header" aria-labelledby="account-header-name">
        <div class="account-header-identity">
          <span class={`tile solid account-header-tile hue-${hue}`} aria-hidden="true">
            <Icon name={icon} size={22} />
          </span>
          <div class="account-header-main">
            <h2 id="account-header-name">{account.name}</h2>
            <p class="account-header-sub">{subtitleParts.join(" · ")}</p>
          </div>
        </div>
        <dl class="account-header-figures">
          <div class="account-header-stat">
            <dt>{t("transactions.account.balance")}</dt>
            <dd id="account-header-balance" class={account.balanceMinor < 0n ? "account-header-balance neg" : "account-header-balance"}>
              {formatMoney(account.balanceMinor, account.currency, language)}
            </dd>
          </div>
          <div class="account-header-stat">
            <dt>{t("transactions.account.monthSoFar", { month: formatMonth(today.slice(0, 7), language) })}</dt>
            <dd id="account-header-month" class="account-header-month">
              <strong class="account-in">+{formatMoney(account.month.inMinor, account.currency, language)}</strong> {t("transactions.account.inWord")}
              {" · "}
              <strong>−{formatMoney(account.month.outMinor, account.currency, language)}</strong> {t("transactions.account.outWord")}
            </dd>
          </div>
        </dl>
        <Sparkline
          line={account.line}
          label={t("accounts.lineLabel", { days: lineDays, from: formatMoney(first, account.currency, language), to: formatMoney(account.balanceMinor, account.currency, language) })}
        />
      </section>
    </div>
  );
}
