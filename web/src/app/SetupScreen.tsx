import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n/i18n";
import type { ApiClient } from "../net/api";
import { encodeClaimQr } from "../spec/webpair";
import { SoloPage } from "./chrome";
import { Icon } from "./icons";
import { QrCode } from "./qr";

/** How often the setup screen asks whether the phone has claimed the installation. */
export const setupPollMs = 2000;

interface Props {
  readonly api: ApiClient;
  /** From the setup address's fragment, which the page already removed from the address bar. */
  readonly setupToken: string;
  readonly onClaimed: () => void;
}

/**
 * The claim QR code for the phone (web-pair.md part 1). The setup token travels from the server's
 * log to the phone's camera through this page; the browser never sends it anywhere.
 */
export function SetupScreen({ api, setupToken, onClaimed }: Props) {
  const text = encodeClaimQr({ origin: location.origin, setup_token: setupToken });
  const [copied, setCopied] = useState(false);
  const copiedRef = useRef(false);

  const clearCopiedClipboard = () => {
    if (!copiedRef.current) {
      return;
    }
    copiedRef.current = false;
    // Best-effort clear so a copied setup QR payload does not linger in the system clipboard.
    void navigator.clipboard?.writeText?.("").catch(() => undefined);
  };

  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      while (!stopped) {
        try {
          if ((await api.status()) === "claimed") {
            clearCopiedClipboard();
            onClaimed();

            return;
          }
        } catch {
          // Keep polling: the server may be restarting.
        }
        await new Promise((resolve) => setTimeout(resolve, setupPollMs));
      }
    };
    void poll();

    return () => {
      stopped = true;
      clearCopiedClipboard();
    };
  }, [api, onClaimed]);

  const copy = () => {
    void navigator.clipboard.writeText(text).then(() => {
      copiedRef.current = true;
      setCopied(true);
    });
  };

  return (
    <SoloPage id="setup" wide>
      <div>
        <h1>{t("setup.heading")}</h1>
        <p class="lede">{t("setup.body")}</p>
      </div>
      <div class="pair-grid">
        <QrCode text={text} label={t("setup.qrLabel")} id="claim-qr" />
        <div class="pair-side">
          <p class="hint">{t("setup.textHint")}</p>
          <textarea id="claim-qr-text" readOnly rows={3} value={text} spellcheck={false} autocomplete="off" />
          <button type="button" id="copy-claim" class="secondary" onClick={copy}>
            <Icon name={copied ? "check" : "copy"} size={18} />
            <span>{copied ? t("setup.copied") : t("setup.copy")}</span>
          </button>
        </div>
      </div>
      <p class="hint" id="setup-newest">
        {t("setup.newestOnly")}
      </p>
      <p class="waiting-line">
        <Icon name="spinner" size={18} />
        <span>{t("setup.waiting")}</span>
      </p>
    </SoloPage>
  );
}
