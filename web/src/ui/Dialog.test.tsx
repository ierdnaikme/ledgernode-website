import { render } from "preact";
import { cleanup, describe, expect, it } from "../test/runner";
import { Dialog } from "./Dialog";

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits until `condition` holds, up to two seconds. The native `close` event and Preact's effect
 * cleanups land a task or a frame later, which a fixed short wait misses on a slow CI runner.
 */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) {
    await wait(10);
  }
}

function mount(props: { onCancel?: () => boolean | undefined } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  let closed = 0;
  render(
    <Dialog
      id="test-dialog"
      onClose={() => {
        closed++;
        render(null, host);
      }}
      {...props}
    >
      <input id="inside" />
      <button type="button" id="inside-close">Close</button>
    </Dialog>,
    host,
  );

  const done = (): void => { render(null, host); host.remove(); opener.remove(); };
  cleanup(done);

  return { host, opener, closed: () => closed, done };
}

describe("Dialog", () => {
  it("opens modally after mount and focuses inside", async () => {
    const { host, done } = mount();
    await wait(10);
    const dialog = host.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
    done();
  });

  it("closes on Escape (cancel), reports it once and returns focus to the opener", async () => {
    const { host, opener, closed, done } = mount();
    await wait(10);
    host.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true }));
    await until(() => closed() === 1 && document.activeElement === opener);
    expect(closed()).toBe(1);
    expect(document.activeElement).toBe(opener);
    done();
  });

  it("stays open when onCancel returns false", async () => {
    const { host, closed, done } = mount({ onCancel: () => false });
    await wait(10);
    const dialog = host.querySelector("dialog")!;
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    await wait(10);
    expect(dialog.open).toBe(true);
    expect(closed()).toBe(0);
    done();
  });

  it("closes on a click on the backdrop, not on a click inside its box", async () => {
    const { host, closed, done } = mount();
    await wait(10);
    const dialog = host.querySelector("dialog")!;
    const box = dialog.getBoundingClientRect();
    dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: box.left + 5, clientY: box.top + 5 }));
    await wait(10);
    expect(dialog.open).toBe(true);
    (host.querySelector("#inside-close") as HTMLElement).click();
    expect(dialog.open).toBe(true);
    dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: box.left - 10, clientY: box.top - 10 }));
    await until(() => closed() === 1);
    expect(closed()).toBe(1);
    done();
  });

  it("closes the dialog and returns focus when it unmounts", async () => {
    const { host, opener, done } = mount();
    await wait(10);
    const dialog = host.querySelector("dialog")!;
    render(null, host);
    await until(() => !dialog.open && document.activeElement === opener);
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    done();
  });
});
