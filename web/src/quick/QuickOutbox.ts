// What the palette needs from the outbox, and Undo for what a send created.
import { showToast } from "../app/Toast";
import { t } from "../i18n/i18n";
import type { InboxClient } from "../inbox/client";

export type Outbox = Pick<InboxClient, "propose" | "withdraw" | "dismiss" | "edit" | "entries" | "pending">;

/**
 * Withdraws what a send created (QD4). Each item that came back withdrawn is dismissed; if any could
 * not be withdrawn, the phone already took it and the toast says so.
 */
export async function undoSent(inbox: Pick<InboxClient, "withdraw" | "dismiss">, itemIds: readonly string[]): Promise<void> {
  let late = false;
  try {
    for (const itemId of itemIds) {
      const after = await inbox.withdraw(itemId);
      if (after.state === "withdrawn") {
        await inbox.dismiss(itemId);
      } else {
        late = true;
      }
    }
  } catch {
    late = true;
  }
  showToast({ message: late ? t("toast.undoTooLate") : t("toast.undone") });
}
