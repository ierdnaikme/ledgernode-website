// The only part of the test harness that touches the document. Used by the test entry only.
import { formatReport, publish, runAll } from "./runner";

/**
 * Closes whatever a test left open and says what it was. A modal dialog or an open popover other
 * than the toast region left behind would make every later test fail (the shortcuts ignore keys
 * while a dialog is open), so the leak is charged to the test that made it. The toast region is
 * itself a popover that stays open while mounted; a mounted one is a leak too (its refcount).
 */
async function teardown(): Promise<string | undefined> {
  if (document.querySelector("dialog[open], [popover]:popover-open") !== null) {
    // Preact runs some effect cleanups a frame later; give them time before calling it a leak.
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const leaks: string[] = [];
  for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) {
    leaks.push(`an open <dialog>${dialog.id === "" ? "" : `#${dialog.id}`}`);
    dialog.close();
  }
  for (const popover of document.querySelectorAll<HTMLElement>("[popover]:popover-open")) {
    if (popover.id === "toast-region") {
      leaks.push("a mounted toast region");
    } else {
      leaks.push(`an open popover${popover.id === "" ? "" : `#${popover.id}`}`);
    }
    popover.hidePopover();
  }

  return leaks.length === 0 ? undefined : leaks.join(", ");
}

export async function start(): Promise<void> {
  const target = document.getElementById("results");
  if (target === null) {
    throw new Error("missing #results element");
  }
  const report = await runAll({ afterEach: teardown });
  const { failed, passed, total } = report.results;
  document.title = `${failed.length === 0 ? "PASS" : "FAIL"} ${passed}/${total}`;
  target.textContent = formatReport(report);
  // Publish last: the Go test treats `done` as "the page is final".
  publish(report);
}
