// Sending a file from the Transactions view (spec/inbox.md 7.6; Phase 3 plan M33, E21): an "Import a
// file" button (the iPad's file picker) and a drop zone over the view, both shown only when the
// phone's snapshot accepts file.import.v1. The worker refuses a file by its size and type, seals and
// uploads its body with progress, and only then stores and posts the item; the file then waits under
// Waiting like any entry. The page keeps nothing of the file.
import { signal } from "@preact/signals";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../app/icons";
import { DbError } from "../db/client";
import { language } from "../i18n/current";
import { type MessageKey, t } from "../i18n/i18n";
import type { InboxClient } from "../inbox/client";

/** What the status line under the head says about the last file. */
export type FileSend =
  | { readonly kind: "sending"; readonly name: string; readonly loaded: number; readonly total: number }
  | { readonly kind: "sent"; readonly name: string; readonly itemId?: string }
  | { readonly kind: "error"; readonly name: string; readonly code: string };

/** Module state, so a remount of the view (an ingest does not remount it) keeps the line. */
export const fileSend = signal<FileSend | null>(null);
const sending = signal(false);

const errorKeys: Readonly<Record<string, MessageKey>> = {
  empty: "files.error.empty",
  too_large: "files.error.too_large",
  not_supported: "files.error.not_supported",
  inbox_full: "files.error.inbox_full",
  upload_failed: "files.error.upload_failed",
};

/** "312 KB" or "4.2 MB", in the interface language. */
export function formatFileSize(bytes: number, locale: string = language): string {
  const format = (n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n);
  if (bytes < 1024 * 1024) {
    return t("files.size.kb", { size: format(Math.max(1, Math.round(bytes / 1024))) });
  }

  return t("files.size.mb", { size: format(Math.round((bytes / (1024 * 1024)) * 10) / 10) });
}

/** Sends files one after another. A drop while one is being sent waits for it. */
let queue: Promise<void> = Promise.resolve();
let sendGeneration = 0;

/** Cancels queued file sends and prevents in-flight callbacks from repopulating fileSend after lock. */
export function cancelFileSends(): void {
  sendGeneration++;
  sending.value = false;
  fileSend.value = null;
}

export function sendFiles(inbox: InboxClient, files: readonly File[]): Promise<void> {
  const gen = sendGeneration;
  queue = queue.then(async () => {
    for (const file of files) {
      if (gen !== sendGeneration) {
        return;
      }
      sending.value = true;
      fileSend.value = { kind: "sending", name: file.name, loaded: 0, total: file.size };
      try {
        const entry = await inbox.dropFile(file, (loaded, total) => {
          if (gen === sendGeneration) {
            fileSend.value = { kind: "sending", name: file.name, loaded, total };
          }
        });
        if (gen !== sendGeneration) {
          return;
        }
        fileSend.value = { kind: "sent", name: file.name, itemId: entry.itemId };
      } catch (error) {
        if (gen !== sendGeneration) {
          return;
        }
        const code = error instanceof DbError && error.code !== undefined ? error.code : "upload_failed";
        fileSend.value = { kind: "error", name: file.name, code };
      } finally {
        if (gen === sendGeneration) {
          sending.value = false;
        }
      }
    }
  });

  return queue;
}

/** The head's "Import a file" button and its hidden file input. */
export function FileImportButton({ inbox }: { readonly inbox: InboxClient }) {
  const input = useRef<HTMLInputElement>(null);

  return (
    <>
      <button
        type="button"
        class="secondary"
        id="file-import"
        title={t("files.importTitle")}
        onClick={() => {
          input.current?.click();
        }}
      >
        <Icon name="upload" size={16} />
        <span>{t("files.import")}</span>
      </button>
      <input
        ref={input}
        type="file"
        id="file-input"
        class="visually-hidden"
        tabIndex={-1}
        aria-hidden="true"
        multiple
        accept=".pdf,.csv,.txt,application/pdf,text/csv"
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          void sendFiles(inbox, files);
        }}
      />
    </>
  );
}

function hasFiles(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes("Files") === true;
}

/**
 * The drop zone over the element with targetId, and the status line. Dropping a file elsewhere on
 * the page does nothing, rather than the browser opening the file and leaving the app.
 */
export function FileDropZone({ inbox, targetId }: { readonly inbox: InboxClient; readonly targetId: string }) {
  const [over, setOver] = useState(false);
  // A layout effect, not useEffect: Preact defers useEffect until after paint, so the listeners
  // would miss a drag that starts just after the view appears (and the browser suite raced it).
  useLayoutEffect(() => {
    const target = document.getElementById(targetId);
    if (target === null) {
      return undefined;
    }
    let depth = 0;
    const enter = (event: DragEvent): void => {
      if (hasFiles(event)) {
        event.preventDefault();
        depth++;
        setOver(true);
      }
    };
    const leave = (event: DragEvent): void => {
      if (hasFiles(event)) {
        depth = Math.max(0, depth - 1);
        if (depth === 0) {
          setOver(false);
        }
      }
    };
    const drop = (event: DragEvent): void => {
      if (hasFiles(event)) {
        event.preventDefault();
        event.stopPropagation();
        depth = 0;
        setOver(false);
        void sendFiles(inbox, [...(event.dataTransfer?.files ?? [])]);
      }
    };
    // Anywhere on the page: allow the drop (so the cursor says so over the zone) and swallow it outside.
    const allow = (event: DragEvent): void => {
      if (hasFiles(event)) {
        event.preventDefault();
        if (event.dataTransfer !== null) {
          event.dataTransfer.dropEffect = target.contains(event.target as Node) ? "copy" : "none";
        }
      }
    };
    target.addEventListener("dragenter", enter);
    target.addEventListener("dragleave", leave);
    target.addEventListener("drop", drop);
    window.addEventListener("dragover", allow);
    window.addEventListener("drop", allow);

    return () => {
      target.removeEventListener("dragenter", enter);
      target.removeEventListener("dragleave", leave);
      target.removeEventListener("drop", drop);
      window.removeEventListener("dragover", allow);
      window.removeEventListener("drop", allow);
    };
  }, [inbox, targetId]);
  const state = fileSend.value;
  const shown = state === null ? "hidden" : followed(state, inbox);

  return (
    <>
      {over && (
        <div class="file-drop-overlay" id="file-drop-overlay" aria-hidden="true">
          <Icon name="upload" size={28} />
          <p class="file-drop-title">{t("files.dropHere")}</p>
          <p class="hint">{t("files.dropHint")}</p>
        </div>
      )}
      {state !== null && shown !== "hidden" && <FileStatus state={state} imported={shown === "imported"} />}
    </>
  );
}

/**
 * "Waiting for your iPhone" follows the file's entry: once the phone imported it the line says so,
 * and once it was decided otherwise (declined, not added, withdrawn) the line goes, because the
 * Waiting chip says that. Before the first list, and while the entry waits, the line stays.
 */
function followed(state: FileSend, inbox: InboxClient): "shown" | "imported" | "hidden" {
  if (state.kind !== "sent" || state.itemId === undefined) {
    return "shown";
  }
  const itemId = state.itemId;
  if (inbox.imported.value.some((f) => f.itemId === itemId)) {
    return "imported";
  }
  const entries = inbox.entries.value;
  if (entries === undefined) {
    return "shown";
  }
  const entry = entries.find((e) => e.itemId === itemId);

  return entry !== undefined && (entry.state === "queued" || entry.state === "sent" || entry.state === "processed") ? "shown" : "hidden";
}

function FileStatus({ state, imported = false }: { readonly state: FileSend; readonly imported?: boolean }) {
  const busy = state.kind === "sending" && sending.value;
  const text =
    state.kind === "sending"
      ? t("files.sending", { name: state.name, percent: String(state.total > 0 ? Math.min(100, Math.floor((state.loaded / state.total) * 100)) : 0) })
      : state.kind === "sent"
        ? t(imported ? "files.imported" : "files.sent", { name: state.name })
        : t(errorKeys[state.code] ?? "files.error.upload_failed", { name: state.name });

  return (
    <div class={`file-status${state.kind === "error" ? " warn" : ""}`} id="file-status" data-state={imported ? "imported" : state.kind} role="status">
      <Icon name={state.kind === "error" ? "alert" : state.kind === "sent" ? "check" : "upload"} size={16} />
      <span class="grow">{text}</span>
      {state.kind === "sending" && <progress id="file-progress" max={Math.max(1, state.total)} value={state.loaded} />}
      {!busy && (
        <button
          type="button"
          class="icon-button"
          id="file-status-dismiss"
          aria-label={t("files.dismiss")}
          title={t("files.dismiss")}
          onClick={() => {
            fileSend.value = null;
          }}
        >
          <Icon name="x" size={15} />
        </button>
      )}
    </div>
  );
}
