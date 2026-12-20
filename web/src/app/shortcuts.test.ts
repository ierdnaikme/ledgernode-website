import { describe, expect, it } from "../test/runner";
import { chordModifier, isMacPlatform, registerChordShortcut, registerShortcut } from "./shortcuts";

function press(target: EventTarget, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);

  return event;
}

describe("shortcuts", () => {
  it("fires on the body, case-insensitively, and stops after unregister", () => {
    let count = 0;
    const off = registerShortcut("n", () => count++);
    press(document.body, "n");
    press(document.body, "N");
    expect(count).toBe(2);
    off();
    press(document.body, "n");
    expect(count).toBe(2);
  });

  it("does not fire in an input, a select or a textarea", () => {
    let count = 0;
    const off = registerShortcut("n", () => count++);
    for (const tag of ["input", "select", "textarea"]) {
      const element = document.createElement(tag);
      document.body.append(element);
      press(element, "n");
      element.remove();
    }
    expect(count).toBe(0);
    off();
  });

  it("does not fire while a dialog is open", () => {
    let count = 0;
    const off = registerShortcut("n", () => count++);
    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    dialog.showModal();
    press(document.body, "n");
    expect(count).toBe(0);
    dialog.close();
    press(document.body, "n");
    expect(count).toBe(1);
    dialog.remove();
    off();
  });

  it("ignores modifiers and held keys, and prevents the default of a handled key", () => {
    let count = 0;
    const off = registerShortcut("x", () => count++);
    press(document.body, "x", { metaKey: true });
    press(document.body, "x", { ctrlKey: true });
    press(document.body, "x", { repeat: true });
    expect(count).toBe(0);
    expect(press(document.body, "x").defaultPrevented).toBe(true);
    expect(press(document.body, "q").defaultPrevented).toBe(false);
    off();
  });

  it("keeps a second registration of the same function when the first unregisters", () => {
    let count = 0;
    const handler = (): void => {
      count++;
    };
    const first = registerShortcut("[", handler);
    const second = registerShortcut("[", handler);
    first();
    press(document.body, "[");
    expect(count).toBe(1);
    second();
    press(document.body, "[");
    expect(count).toBe(1);
  });

  it("calls the latest handler for a key, and the earlier one again after it unregisters", () => {
    const calls: string[] = [];
    const first = registerShortcut("n", () => calls.push("first"));
    const second = registerShortcut("n", () => calls.push("second"));
    press(document.body, "n");
    second();
    press(document.body, "n");
    first();
    press(document.body, "n");
    expect(calls.join(",")).toBe("second,first");
  });
});

describe("chord shortcuts", () => {
  const mac = isMacPlatform();
  const chord: KeyboardEventInit = mac ? { metaKey: true } : { ctrlKey: true };
  const other: KeyboardEventInit = mac ? { ctrlKey: true } : { metaKey: true };

  it("need exactly ⌘ on a Mac and exactly Ctrl elsewhere, never with Shift or Alt", () => {
    const none = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    expect(chordModifier({ ...none, metaKey: true }, true)).toBe(true);
    expect(chordModifier({ ...none, ctrlKey: true }, true)).toBe(false);
    expect(chordModifier({ ...none, ctrlKey: true }, false)).toBe(true);
    expect(chordModifier({ ...none, metaKey: true }, false)).toBe(false);
    for (const mac of [true, false]) {
      const base = mac ? { ...none, metaKey: true } : { ...none, ctrlKey: true };
      expect(chordModifier({ ...base, shiftKey: true }, mac)).toBe(false);
      expect(chordModifier({ ...base, altKey: true }, mac)).toBe(false);
      expect(chordModifier({ ...none, metaKey: true, ctrlKey: true }, mac)).toBe(false);
      expect(chordModifier(none, mac)).toBe(false);
    }
    expect(isMacPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe(true);
    expect(isMacPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(false);
  });

  it("fires with the platform's modifier, also while typing, and prevents the default", () => {
    let count = 0;
    const off = registerChordShortcut("k", () => count++);
    expect(press(document.body, "k", chord).defaultPrevented).toBe(true);
    const input = document.createElement("input");
    document.body.append(input);
    press(input, "k", chord);
    input.remove();
    expect(count).toBe(2);
    press(document.body, "k");
    press(document.body, "k", other);
    press(document.body, "k", { ...chord, shiftKey: true });
    press(document.body, "k", { ...chord, altKey: true });
    expect(count).toBe(2);
    off();
    press(document.body, "k", chord);
    expect(count).toBe(2);
  });

  it("never fires while a dialog is open or on a held key", () => {
    let count = 0;
    const off = registerChordShortcut("k", () => count++);
    press(document.body, "k", { ...chord, repeat: true });
    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    dialog.showModal();
    press(document.body, "k", chord);
    dialog.close();
    dialog.remove();
    expect(count).toBe(0);
    off();
  });

  it("leaves a plain shortcut for the same key alone", () => {
    const calls: string[] = [];
    const plain = registerShortcut("k", () => calls.push("plain"));
    const offChord = registerChordShortcut("k", () => calls.push("chord"));
    press(document.body, "k");
    press(document.body, "k", chord);
    expect(calls.join(",")).toBe("plain,chord");
    offChord();
    plain();
  });
});
