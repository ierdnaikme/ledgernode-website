// The proposal kinds the change UI uses, and the marker a row with a waiting change shows (moved
// from RowActions.tsx). No window, no document.
import { t } from "../i18n/i18n";
import type { PendingChange } from "../inbox/pending";

/** The kinds of the snapshot's `accepts` that the change UI uses. */
export const updateKind = "transaction.update.v1";
export const deleteKind = "transaction.delete.v1";

/** The marker a row with a waiting change shows (E11), or null. */
export function markerText(transactionId: string, pending: readonly PendingChange[]): string | null {
  const kinds = new Set(pending.filter((p) => p.transactionId === transactionId).map((p) => p.kind));
  if (kinds.has("delete")) {
    return t("edit.marker.delete");
  }
  if (kinds.has("update")) {
    return t("edit.marker.update");
  }
  if (kinds.has("review")) {
    return t("edit.marker.review");
  }

  return null;
}
