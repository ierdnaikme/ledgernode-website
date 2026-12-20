// One toast at a time, in a single live region at the bottom centre (a popover; see ToastRegion). It lasts 6 seconds,
// pauses while hovered or focused, and may offer Undo. `showToast` replaces whatever is showing.
import { signal } from "@preact/signals";
import { render } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { t } from "../i18n/i18n";
import { Icon } from "./icons";

export const toastMs = 6000;

export interface ToastOptions {
  readonly message: string;
  /** Called when Undo is pressed. The toast closes first. */
  readonly undo?: () => void | Promise<void>;
  /** Overrides the 6 seconds (tests). */
  readonly durationMs?: number;
}

interface ToastState extends ToastOptions {
  readonly serial: number;
}

const current = signal<ToastState | null>(null);
let serial = 0;

export function showToast(options: ToastOptions): void {
  current.value = { ...options, serial: ++serial };
}

export function dismissToast(): void {
  current.value = null;
}

/**
 * The region is a manual popover, so it sits in the top layer; and while a modal dialog is open it
 * lives inside that dialog, because a modal makes everything outside itself inert (a popover in the
 * body would show above the backdrop, yet its Undo could not be clicked). `ui/Dialog` calls
 * `placeToast` after it opens and after it closes, so nothing watches the page. The region is
 * always in the page, so a screen reader announces each new message. It is mounted once, from the
 * shell, in its own Preact root: moving it never touches the app's tree.
 */
export function ToastRegion() {
  useLayoutEffect(() => mountRegion(), []);

  return null;
}

let host: HTMLElement | null = null;
let mounts = 0;

/** Moves the toast region into the newest open modal dialog, or back to the body; call it after a dialog opens or closes. */
export function placeToast(): void {
  if (host === null) {
    return;
  }
  const open = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
  const target = open.item(open.length - 1) ?? document.body;
  // Moving a popover hides it; it is shown again below.
  if (host.parentElement !== target) {
    target.append(host);
  }
  try {
    if (!host.matches(":popover-open")) {
      host.showPopover();
    }
  } catch {
    // No popover support: the region keeps its fixed position and z-index.
  }
}

/** One region for the page: a second mount (a test that never unmounted) shares it. */
function mountRegion(): () => void {
  mounts++;
  if (host === null) {
    host = document.createElement("div");
    host.id = "toast-region";
    host.className = "toast-region";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    host.setAttribute("popover", "manual");
    document.body.append(host);
    render(<ToastView />, host);
  }
  placeToast();

  return () => {
    if (--mounts === 0 && host !== null) {
      render(null, host);
      host.remove();
      host = null;
    }
  };
}

function ToastView() {
  const toast = current.value;

  return toast === null ? null : <ToastBody key={toast.serial} toast={toast} />;
}

function ToastBody({ toast }: { readonly toast: ToastState }) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const remaining = useRef(toast.durationMs ?? toastMs);
  const startedAt = useRef(0);

  const start = (): void => {
    stop();
    startedAt.current = Date.now();
    timer.current = setTimeout(() => {
      if (current.peek()?.serial === toast.serial) {
        dismissToast();
      }
    }, remaining.current);
  };
  const stop = (): void => {
    if (timer.current !== undefined) {
      clearTimeout(timer.current);
      timer.current = undefined;
      remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current));
    }
  };
  const pause = stop;
  // A layout effect, so the timer runs from the moment the toast is in the page: a hover just
  // after it appears must find it.
  useLayoutEffect(() => {
    start();

    return () => {
      if (timer.current !== undefined) {
        clearTimeout(timer.current);
      }
    };
  }, []);

  return (
    <div id="toast" class="toast" onPointerEnter={pause} onPointerLeave={start} onFocusIn={pause} onFocusOut={start}>
      <span class="toast-icon">
        <Icon name="check" size={16} />
      </span>
      <span class="toast-message">{toast.message}</span>
      {toast.undo !== undefined && (
        <button
          type="button"
          data-action="undo"
          onClick={() => {
            const undo = toast.undo;
            dismissToast();
            void undo?.();
          }}
        >
          <Icon name="undo" size={16} />
          {t("toast.undo")}
        </button>
      )}
    </div>
  );
}
