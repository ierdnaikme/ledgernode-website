import { t } from "../i18n/i18n";
import { SoloPage } from "./chrome";

/** An unclaimed installation opened without its setup address. */
export function NotSetUpScreen() {
  return (
    <SoloPage id="not-set-up-screen" icon="qr" hue="amber">
      <div>
        <h1>{t("app.title")}</h1>
        <p class="status-kicker" id="not-set-up">
          {t("app.notSetUp")}
        </p>
        <p class="lede">{t("notSetUp.body")}</p>
      </div>
    </SoloPage>
  );
}
