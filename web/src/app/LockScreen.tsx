import { t } from "../i18n/i18n";
import { SoloPage } from "./chrome";
import { Icon } from "./icons";

interface Props {
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly onUnlock: () => void;
}

/**
 * The page is locked: the keys and any plaintext exist only in a running worker, and there is none.
 * Unlocking asks for the passkey, which releases the PRF output that unwraps the keys (D2).
 */
export function LockScreen({ busy, error, onUnlock }: Props) {
  return (
    <SoloPage id="lock" icon="lock">
      <div>
        <h1>{t("lock.heading")}</h1>
        <p class="lede">{t("lock.body")}</p>
      </div>
      {error === undefined ? null : (
        <p class="banner neg" role="alert" id="lock-error">
          {error}
        </p>
      )}
      <button type="button" id="unlock" class="lg block" disabled={busy} onClick={onUnlock}>
        <Icon name="lock" size={18} />
        <span>{t("lock.unlock")}</span>
      </button>
    </SoloPage>
  );
}
