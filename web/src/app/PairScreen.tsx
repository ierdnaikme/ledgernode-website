import { useEffect, useRef, useState } from "preact/hooks";
import { base64urlDecode, base64urlEncode } from "../crypto/bytes";
import { t } from "../i18n/i18n";
import type { DeviceRecord, PairedDevice, SealedToken } from "../keystore/idb";
import { readDevice, writeDevice } from "../keystore/idb";
import { ApiError, type ApiClient } from "../net/api";
import { SpecError } from "../spec/errors";
import { type PairingQr, encodePairingQr, verifyConfirmationMac } from "../spec/webpair";
import { SoloPage } from "./chrome";
import { Icon } from "./icons";
import { QrCode } from "./qr";
import { SafariHint } from "./WaitingScreen";

/** How often the browser asks whether the phone has completed the pairing (web-pair.md part 2). */
export const pairPollMs = 1000;
/** Local monotonic lifetime matching the server's 10-minute pairing window. */
const pairLifetimeMs = 10 * 60 * 1000;

type Phase =
  | { readonly kind: "ready"; readonly error?: string }
  | { readonly kind: "working" }
  | { readonly kind: "showing"; readonly text: string };

interface Props {
  readonly api: ApiClient;
  /** Unlocks this browser's keys, enrolling a passkey first if there is none. */
  readonly ensureKeys: () => Promise<void>;
  /** Seals the bearer token under this browser's recipient key in the worker. */
  readonly sealToken: (token: string, deviceId: string, installationId: string) => Promise<SealedToken>;
  /** The pairing is confirmed and stored; persisted is navigator.storage.persist()'s answer. */
  readonly onPaired: (record: PairedDevice, token: string, persisted: boolean | undefined) => void;
  /** The confirmation failed: erase everything, so the next attempt starts with new keys. */
  readonly onRefused: () => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Writes the pins and the sealed token over the enrolled record: no plaintext bearer token in IDB. */
function pairedRecord(
  enrolled: DeviceRecord,
  qr: PairingQr,
  sealedToken: SealedToken,
  phone: { installation_id: string; phone_device_id: string; phone_signing_public_key: string; phone_inbox_public_key: string },
): PairedDevice {
  return {
    stage: "paired",
    credentialId: enrolled.credentialId,
    prfSalt: enrolled.prfSalt,
    label: enrolled.label,
    recipientPublicKey: enrolled.recipientPublicKey,
    signingPublicKey: enrolled.signingPublicKey,
    wrappedRecipientKey: enrolled.wrappedRecipientKey,
    wrappedSigningKey: enrolled.wrappedSigningKey,
    origin: qr.origin,
    installationId: phone.installation_id,
    deviceId: qr.browser_device_id,
    sealedToken,
    phoneDeviceId: phone.phone_device_id,
    phoneSigningPublicKey: base64urlDecode(phone.phone_signing_public_key, 65),
    phoneInboxPublicKey: base64urlDecode(phone.phone_inbox_public_key, 65),
    pairedAtMs: Date.now(),
  };
}

/**
 * Pairing (web-pair.md part 2): enroll or unlock, start a session, show the QR code with a fresh
 * pairing secret that never leaves the page, poll until the phone completes, then verify the
 * phone's MAC before pinning anything. A pairing in progress lives in memory only.
 */
export function PairScreen({ api, ensureKeys, sealToken, onPaired, onRefused }: Props) {
  const [phase, setPhase] = useState<Phase>({ kind: "ready" });
  const [label, setLabel] = useState<string | undefined>(undefined);
  // The session to cancel if the page leaves the screen while the phone has not answered.
  const pending = useRef<{ pairingId: string; token: string } | undefined>(undefined);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;

    return () => {
      alive.current = false;
      const session = pending.current;
      if (session !== undefined) {
        void api.pairCancel(session.pairingId, session.token).catch(() => undefined);
      }
    };
  }, [api]);

  const fail = (error: string) => {
    pending.current = undefined;
    if (alive.current) {
      setPhase({ kind: "ready", error });
    }
  };

  const start = async () => {
    setPhase({ kind: "working" });
    try {
      // The passkey ceremony, if any, is the first await after the click.
      await ensureKeys();
    } catch {
      fail(t("pair.unlockFailed"));

      return;
    }
    try {
      const enrolled = await readDevice();
      if (enrolled === undefined) {
        throw new Error("no device record after enrollment");
      }
      setLabel(enrolled.label);
      const recipient = base64urlEncode(enrolled.recipientPublicKey);
      const signing = base64urlEncode(enrolled.signingPublicKey);
      const session = await api.pairStart({ browser_label: enrolled.label, browser_recipient_public_key: recipient, browser_signing_public_key: signing });
      const expiresAtMono = performance.now() + pairLifetimeMs;
      pending.current = { pairingId: session.pairingId, token: session.token };
      const qr: PairingQr = {
        browser_device_id: session.browserDeviceId,
        browser_label: enrolled.label,
        browser_recipient_public_key: recipient,
        browser_signing_public_key: signing,
        origin: location.origin,
        pairing_id: session.pairingId,
        pairing_secret: base64urlEncode(crypto.getRandomValues(new Uint8Array(32))),
      };
      setPhase({ kind: "showing", text: encodePairingQr(qr) });

      for (;;) {
        await sleep(pairPollMs);
        if (!alive.current) {
          return;
        }
        if (performance.now() > expiresAtMono) {
          fail(t("pair.expired"));

          return;
        }
        let answer;
        try {
          answer = await api.pairStatus(session.pairingId, session.token);
        } catch (error) {
          if (error instanceof ApiError) {
            fail(error.code === "pairing_expired" ? t("pair.expired") : t("pair.failed"));

            return;
          }
          continue; // a network error: keep polling
        }
        if (answer.state !== "completed") {
          if (answer.state === "cancelled") {
            fail(t("pair.cancelled"));

            return;
          }
          continue;
        }
        pending.current = undefined;
        try {
          await verifyConfirmationMac(qr, answer.phone, answer.confirmation_mac);
        } catch (error) {
          if (!(error instanceof SpecError)) {
            throw error;
          }
          // The server, or something between it and the phone, changed the phone's reply. Pin
          // nothing, tell the server to forget this browser, and erase every key.
          await api.deleteSelf(session.token).catch(() => undefined);
          await onRefused();
          fail(t("pair.macMismatch"));

          return;
        }
        const sealedToken = await sealToken(session.token, qr.browser_device_id, answer.phone.installation_id);
        const record = pairedRecord(enrolled, qr, sealedToken, answer.phone);
        await writeDevice(record);
        const persisted = await navigator.storage?.persist?.().catch(() => false);
        onPaired(record, session.token, persisted);

        return;
      }
    } catch {
      fail(t("pair.failed"));
    }
  };

  return (
    <SoloPage id="pair" wide>
      <div>
        <h1>{t("pair.heading")}</h1>
        <p class="lede">{phase.kind === "showing" ? t("pair.scan") : t("pair.body")}</p>
      </div>
      {phase.kind === "showing" ? (
        <>
          <div class="pair-grid">
            <QrCode text={phase.text} label={t("pair.qrLabel")} id="pairing-qr" />
            <div class="pair-side">
              <p class="hint">{t("pair.textHint")}</p>
              <textarea id="pairing-qr-text" readOnly rows={6} value={phase.text} spellcheck={false} autocomplete="off" />
            </div>
          </div>
          <p class="waiting-line" id="pair-waiting">
            <Icon name="spinner" size={18} />
            <span>{t("pair.waiting")}</span>
          </p>
        </>
      ) : (
        <>
          {phase.kind === "ready" && phase.error !== undefined ? (
            <p class="banner neg" role="alert" id="pair-error">
              {phase.error}
            </p>
          ) : null}
          <button type="button" id="pair-start" class="lg block" disabled={phase.kind === "working"} onClick={() => void start()}>
            <Icon name="phone" size={18} />
            <span>{t("pair.start")}</span>
          </button>
        </>
      )}
      {label === undefined ? null : <SafariHint label={label} />}
    </SoloPage>
  );
}
