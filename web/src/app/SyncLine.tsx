import { t } from "../i18n/i18n";
import type { SyncState } from "../net/sync";

const dayMs = 24 * 60 * 60 * 1000;

/** A snapshot at least this old is rendered as a warning so withholding is visible (F-06). */
export const staleThresholdMs = dayMs;

/** Whole days since createdAtMs when at or past staleThresholdMs, or null while fresh. */
export function staleDays(createdAtMs: number, nowMs = Date.now()): number | null {
  const ageMs = nowMs - createdAtMs;
  if (ageMs < staleThresholdMs) {
    return null;
  }

  return Math.floor(ageMs / dayMs);
}

/** "14:32" today, or a date and time otherwise, in the snapshot's own language (D9). */
export function syncedAt(createdAtMs: number, language: string, now = new Date()): string {
  const created = new Date(createdAtMs);
  const sameDay = created.toDateString() === now.toDateString();
  const format = new Intl.DateTimeFormat(language, sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });

  return format.format(created);
}

/**
 * When the phone built the data shown, and why a newer snapshot is not shown if one was refused.
 * The numbers stay visible either way.
 */
export function SyncLine({ state, waiting = 0, now = new Date() }: { readonly state: SyncState; readonly waiting?: number; readonly now?: Date }) {
  const loaded = state.loaded;
  const days = loaded === undefined ? null : staleDays(loaded.createdAtMs, now.getTime());
  const stale = days !== null;
  const syncedText =
    loaded === undefined
      ? ""
      : stale
        ? t("sync.lastSyncedStale", {
            time: syncedAt(loaded.createdAtMs, loaded.interfaceLanguage, now),
            age: days === 1 ? t("sync.age.day") : t("sync.age.days", { count: days }),
          })
        : t("sync.lastSynced", { time: syncedAt(loaded.createdAtMs, loaded.interfaceLanguage, now) });

  return (
    <div class="sync-line" id="sync-line">
      {loaded === undefined ? null : (
        <p id="synced-at" class={state.offline || stale ? "outcome warn" : "outcome ok"} data-stale={stale ? "true" : undefined}>
          {syncedText}
        </p>
      )}
      {waiting > 0 && (
        <p id="sync-waiting" class="outcome">
          {waiting === 1 ? t("sync.waiting.one") : t("sync.waiting.other", { count: waiting })}
        </p>
      )}
      {state.error === undefined ? null : (
        <p class="banner neg" role="status" id="sync-error" data-code={state.error}>
          {state.error === "version.rollback" ? t("sync.rollback") : t("sync.refused", { code: state.error })}
        </p>
      )}
      {state.offline ? (
        <p class="banner warn" role="status" id="sync-offline">
          {t("sync.offline")}
        </p>
      ) : null}
    </div>
  );
}
