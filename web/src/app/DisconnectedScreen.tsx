import { t } from "../i18n/i18n";
import { SoloPage } from "./chrome";

interface Props {
  readonly onPairAgain: () => void;
}

/** This browser erased its local state: no keys, no pins, no cached snapshot remain. */
export function DisconnectedScreen({ onPairAgain }: Props) {
  return (
    <SoloPage id="disconnected" icon="unlink" hue="neg">
      <div>
        <h1>{t("disconnected.heading")}</h1>
        <p class="lede">{t("disconnected.body")}</p>
      </div>
      <button type="button" id="pair-again" class="lg block" onClick={onPairAgain}>
        {t("disconnected.pairAgain")}
      </button>
    </SoloPage>
  );
}
