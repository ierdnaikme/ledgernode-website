import { t } from "../i18n/i18n";
import { SoloPage } from "./chrome";

/** D2: a browser whose passkey cannot give a PRF output is never paired, and there is no fallback. */
export function UnsupportedScreen() {
  return (
    <SoloPage id="unsupported" icon="alert" hue="warn">
      <div>
        <h1>{t("unsupported.heading")}</h1>
        <p class="lede">{t("unsupported.body")}</p>
      </div>
      <p class="banner info">{t("unsupported.browsers")}</p>
    </SoloPage>
  );
}
