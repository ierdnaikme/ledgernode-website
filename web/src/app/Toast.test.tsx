import { render } from "preact";
import { cleanup, describe, expect, it } from "../test/runner";
import { Dialog } from "../ui/Dialog";
import { ToastRegion, dismissToast, showToast } from "./Toast";

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  render(<ToastRegion />, host);

  const done = (): void => { dismissToast(); render(null, host); host.remove(); };
  cleanup(done);

  return { host, done };
}

describe("Toast", () => {
  it("is a live region that shows the message and nothing when idle", async () => {
    const { done } = mount();
    await wait(10);
    expect(document.querySelector("#toast-region")!.getAttribute("role")).toBe("status");
    expect(document.querySelector("#toast")).toBe(null);
    showToast({ message: "Sent to your iPhone." });
    await wait(10);
    expect(document.querySelector("#toast")!.textContent).toContain("Sent to your iPhone.");
    expect(document.querySelector("button[data-action=undo]")).toBe(null);
    done();
  });

  it("calls Undo back and closes", async () => {
    const { done } = mount();
    let undone = 0;
    showToast({ message: "Sent.", undo: () => { undone++; } });
    await wait(10);
    (document.querySelector("button[data-action=undo]") as HTMLElement).click();
    await wait(10);
    expect(undone).toBe(1);
    expect(document.querySelector("#toast")).toBe(null);
    done();
  });

  it("expires after its duration", async () => {
    const { done } = mount();
    showToast({ message: "Soon gone.", durationMs: 40 });
    await wait(10);
    expect(document.querySelector("#toast")).not.toBe(null);
    await wait(80);
    expect(document.querySelector("#toast")).toBe(null);
    done();
  });

  it("pauses while hovered and runs out after the pointer leaves", async () => {
    const { done } = mount();
    showToast({ message: "Hold on.", durationMs: 60 });
    await wait(10);
    const toast = document.querySelector("#toast") as HTMLElement;
    toast.dispatchEvent(new PointerEvent("pointerenter"));
    await wait(120);
    expect(document.querySelector("#toast")).not.toBe(null);
    toast.dispatchEvent(new PointerEvent("pointerleave"));
    await wait(30);
    expect(document.querySelector("#toast")).not.toBe(null);
    await wait(80);
    expect(document.querySelector("#toast")).toBe(null);
    done();
  });

  it("replaces the toast on show", async () => {
    const { done } = mount();
    showToast({ message: "First." });
    await wait(10);
    showToast({ message: "Second." });
    await wait(10);
    expect(document.querySelectorAll("#toast").length).toBe(1);
    expect(document.querySelector("#toast")!.textContent).toContain("Second.");
    done();
  });

  it("stays clickable while a modal dialog is open, and returns to the page when it closes", async () => {
    const { done } = mount();
    await wait(10);
    const region = document.querySelector("#toast-region") as HTMLElement;
    expect(region.parentElement).toBe(document.body);
    const dialogHost = document.createElement("div");
    document.body.append(dialogHost);
    cleanup(() => { render(null, dialogHost); dialogHost.remove(); });
    render(<Dialog onClose={() => undefined}><p>Inside</p></Dialog>, dialogHost);
    await wait(10);
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    expect(dialog.open).toBe(true);
    expect(region.parentElement).toBe(dialog);
    let undone = 0;
    showToast({ message: "Sent.", undo: () => { undone++; } });
    await wait(10);
    const undo = document.querySelector("button[data-action=undo]") as HTMLElement;
    const box = undo.getBoundingClientRect();
    // A modal's backdrop and inertness would put something else, or nothing reachable, at this point.
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    expect(hit !== null && undo.contains(hit)).toBe(true);
    expect(undo.matches(":popover-open *, :popover-open")).toBe(true);
    undo.click();
    await wait(10);
    expect(undone).toBe(1);
    render(null, dialogHost);
    dialogHost.remove();
    await wait(10);
    expect(document.querySelector("#toast-region")).toBe(region);
    expect(region.parentElement).toBe(document.body);
    expect(region.matches(":popover-open")).toBe(true);
    done();
  });
});
