import { t } from "../i18n/i18n";
import type { KeyInfo } from "../keystore/keystore";
import { DataPanel } from "./DataPanel";
import { Icon } from "./icons";

/**
 * Safari may delete a site's storage after seven days without a visit, which would force a new
 * pairing; a site added to the Dock is exempt (proposal section 5).
 */
export function SafariHint({ label }: { readonly label: string }) {
  return label === "Safari on Mac" ? (
    <p class="banner info" id="safari-hint">
      {t("pair.safariHint")}
    </p>
  ) : null;
}

interface Props {
  readonly keys: KeyInfo;
  readonly persisted: boolean | undefined;
}

/** Paired and unlocked, before the phone has published a snapshot. */
export function WaitingScreen({ keys, persisted }: Props) {
  return (
    <main id="waiting" class="content">
      <section class="card waiting-card">
        <div class="status-mark hue-green">
          <Icon name="check" size={28} />
        </div>
        <div>
          <h1>{t("waiting.heading")}</h1>
          <p class="lede">{t("waiting.body")}</p>
        </div>
        <p class="waiting-line">
          <Icon name="spinner" size={18} />
          <span>{t("setup.waiting")}</span>
        </p>
      </section>
      <SafariHint label={keys.label} />
      <DataPanel keys={keys} persisted={persisted} />
    </main>
  );
}
