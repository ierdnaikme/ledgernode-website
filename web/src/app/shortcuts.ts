// Keyboard shortcuts (quick-entry plan QD9, trap T6): one keydown listener on `document`. A view
// registers a handler while it is mounted and unregisters it on cleanup; the lock screens mount no
// view, so no shortcut fires while the app is locked. A shortcut never fires while focus is in an
// input, select or textarea, while any dialog is open, with a modifier held, or on a held key. The
// listener does not touch idle.ts: it only reads events, so activity tracking is unchanged.
//
// A chord is the one exception: it fires for exactly ⌘ on a Mac or exactly
// Ctrl elsewhere with its key, also while typing, but never while a dialog is open or on a held key.

type Handler = (event: KeyboardEvent) => void;

const handlers = new Map<string, Handler[]>();
const chords = new Map<string, Handler[]>();
let installed = false;

/** True when the event's target is something the user types into. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
    return true;
  }

  return target.isContentEditable;
}

/** True on a Mac (and an iPad), where the chord modifier is ⌘ rather than Ctrl. */
export function isMacPlatform(userAgent = navigator.userAgent): boolean {
  return /Macintosh|Mac OS X|iPhone|iPad/.test(userAgent);
}

/** True when the event carries exactly the chord modifier: ⌘ alone on a Mac, Ctrl alone elsewhere. */
export function chordModifier(event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, mac: boolean): boolean {
  if (event.altKey || event.shiftKey) {
    return false;
  }

  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

function onChord(event: KeyboardEvent): void {
  if (!chordModifier(event, isMacPlatform())) {
    return;
  }
  const list = chords.get(event.key.toLowerCase());
  const handler = list?.[list.length - 1];
  if (handler === undefined || document.querySelector("dialog[open]") !== null) {
    return;
  }
  event.preventDefault();
  handler(event);
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.repeat) {
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) {
    onChord(event);

    return;
  }
  const list = handlers.get(event.key.toLowerCase());
  const handler = list?.[list.length - 1];
  if (handler === undefined || isTyping(event.target) || document.querySelector("dialog[open]") !== null) {
    return;
  }
  event.preventDefault();
  handler(event);
}

function add(map: Map<string, Handler[]>, key: string, handler: Handler): () => void {
  const name = key.toLowerCase();
  map.set(name, [...(map.get(name) ?? []), handler]);
  if (!installed) {
    document.addEventListener("keydown", onKeyDown);
    installed = true;
  }

  return () => {
    // Remove this registration only: two mounts may register the same function (two AppShells
    // while one screen hands over to the next), and the first cleanup must not drop the second.
    const list = map.get(name) ?? [];
    const at = list.lastIndexOf(handler);
    const rest = at < 0 ? list : [...list.slice(0, at), ...list.slice(at + 1)];
    if (rest.length === 0) {
      map.delete(name);
    } else {
      map.set(name, rest);
    }
    if (handlers.size === 0 && chords.size === 0 && installed) {
      document.removeEventListener("keydown", onKeyDown);
      installed = false;
    }
  };
}

/**
 * Calls `handler` when `key` (compared in lower case: "n", "x", "escape") is pressed outside the
 * guards above. With several handlers for one key, the latest registered wins. Returns the cleanup.
 */
export function registerShortcut(key: string, handler: Handler): () => void {
  return add(handlers, key, handler);
}

/**
 * Calls `handler` when `key` is pressed with exactly ⌘ (on a Mac) or exactly Ctrl (elsewhere), also
 * while typing, but not while a dialog is open or on a held key. Returns the cleanup.
 */
export function registerChordShortcut(key: string, handler: Handler): () => void {
  return add(chords, key, handler);
}
