// A modal <dialog> wrapper (quick-entry plan, traps T1 and T2). The dialog is opened with
// showModal() in an effect after mount and closed in the cleanup; Escape and a click on the
// backdrop close it; focus returns to where it came from. A parent mounts the component to open
// the dialog and unmounts it from `onClose`.
import type { ComponentChildren, DialogHTMLAttributes } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { placeToast } from "../app/Toast";

type DialogAttributes = Omit<DialogHTMLAttributes<HTMLDialogElement>, "onClose" | "onCancel" | "open" | "children" | "ref">;

export interface DialogProps extends DialogAttributes {
  /** Called once the dialog has closed (Escape, a backdrop click, or `close()`). Unmount here. */
  readonly onClose: () => void;
  /**
   * Called on Escape, before the dialog closes. Return `false` to keep it open (for example, when
   * the first Escape only closes a word's options).
   */
  readonly onCancel?: () => boolean | undefined;
  /** Closes on a click outside the dialog's box. Default true. */
  readonly closeOnBackdrop?: boolean;
  /** Where focus goes when the dialog closes. Default: the element that had focus when it opened. */
  readonly returnTo?: HTMLElement | null;
  readonly children?: ComponentChildren;
}

/** True when a click that targeted the dialog element itself landed outside its box (the backdrop). */
export function isBackdropClick(dialog: HTMLElement, event: MouseEvent): boolean {
  if (event.target !== dialog) {
    return false;
  }
  const box = dialog.getBoundingClientRect();

  return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
}

export function Dialog({ onClose, onCancel, closeOnBackdrop = true, returnTo, children, ...attributes }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const latest = useRef({ onClose, onCancel, closeOnBackdrop, returnTo });
  latest.current = { onClose, onCancel, closeOnBackdrop, returnTo };

  // A layout effect, so the dialog is open as soon as the commit ends, not a frame later.
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null) {
      return undefined;
    }
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let closedReported = false;
    const onNativeClose = (): void => {
      if (!closedReported) {
        closedReported = true;
        latest.current.onClose();
      }
    };
    const onNativeCancel = (event: Event): void => {
      // Close it ourselves, so the first Escape behaves the same in every browser.
      event.preventDefault();
      if (latest.current.onCancel?.() !== false) {
        dialog.close();
      }
    };
    dialog.addEventListener("close", onNativeClose);
    dialog.addEventListener("cancel", onNativeCancel);
    if (!dialog.open) {
      dialog.showModal();
    }
    // The toast must be inside an open modal to be clickable.
    placeToast();

    return () => {
      dialog.removeEventListener("close", onNativeClose);
      dialog.removeEventListener("cancel", onNativeCancel);
      if (dialog.open) {
        dialog.close();
      }
      // Before Preact removes the dialog, so the toast is not taken away with it.
      placeToast();
      const target = latest.current.returnTo ?? origin;
      if (target?.isConnected === true) {
        target.focus();
      }
    };
  }, []);

  return (
    <dialog
      {...attributes}
      ref={ref}
      onClick={(event) => {
        if (latest.current.closeOnBackdrop && ref.current !== null && isBackdropClick(ref.current, event)) {
          ref.current.close();
        }
      }}
    >
      {children}
    </dialog>
  );
}
