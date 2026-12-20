import type { Entry } from "../inbox/client";
import { processedPatienceMs } from "../inbox/outbox";
import { describe, expect, it } from "../test/runner";
import { actionsFor, reasonText, waitingCount } from "./WaitingSection";

const now = 1_790_000_000_000;

function entry(state: Entry["state"], reason: string | null = null, updatedAtMs = now): Entry {
  return { itemId: `id-${state}`, createdAtMs: updatedAtMs, updatedAtMs, state, reason, proposal: null, change: null, file: null };
}

describe("the waiting section", () => {
  it("offers a file only withdraw and dismiss: it is never edited or sent again (E21)", () => {
    const file = { name: "statement.pdf", media_type: "application/pdf" as const, size: 1000 };
    const old = now - processedPatienceMs;
    expect(actionsFor({ ...entry("queued"), file }, now)).toEqual(["withdraw"]);
    expect(actionsFor({ ...entry("withdrawn"), file }, now)).toEqual(["dismiss"]);
    expect(actionsFor({ ...entry("processed", null, old), file }, now)).toEqual(["dismiss"]);
    expect(actionsFor({ ...entry("declined"), file }, now)).toEqual(["dismiss"]);
    expect(actionsFor({ ...entry("invalid", "file_missing"), file }, now)).toEqual(["dismiss"]);
  });

  it("offers the actions of Browser flow for each state", () => {
    const old = now - processedPatienceMs;
    expect(actionsFor(entry("queued"), now)).toEqual(["withdraw", "edit"]);
    expect(actionsFor(entry("sent"), now)).toEqual(["withdraw", "edit"]);
    expect(actionsFor(entry("withdrawn"), now)).toEqual(["edit", "dismiss"]);
    expect(actionsFor(entry("processed"), now)).toEqual([]);
    expect(actionsFor(entry("processed", null, old), now)).toEqual(["resend", "dismiss"]);
    for (const state of ["declined", "invalid", "failed", "conflicted"] as const) {
      expect(actionsFor(entry(state), now)).toEqual(["editAgain", "dismiss"]);
    }
  });

  it("says why an entry was not added in plain words, and something generic for a new reason", () => {
    expect(reasonText(entry("invalid", "category_unavailable"))).toBe("The category is archived, unknown, or of the wrong kind.");
    expect(reasonText(entry("invalid", "unreadable"))).toBe("Your iPhone couldn't open this entry.");
    expect(reasonText(entry("invalid", "split_invalid"))).toBe("The entry was incomplete or inconsistent.");
    expect(reasonText(entry("invalid", "a_later_reason"))).toBe("LedgerNode didn't add this entry.");
    expect(reasonText(entry("failed", "invalid_item"))).toBe("This is a fault in the website, not in what you typed (code invalid_item).");
    expect(reasonText(entry("sent"))).toBe(null);
  });

  it("counts for the sync line only what is still on its way to the phone or with it", () => {
    const all = (["queued", "sent", "processed", "withdrawn", "declined", "invalid", "failed"] as const).map((s) => entry(s));
    expect(waitingCount(all)).toBe(3);
    expect(waitingCount(undefined)).toBe(0);
  });
});
