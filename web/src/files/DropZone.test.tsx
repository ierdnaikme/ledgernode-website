import { render } from "preact";
import { DbError } from "../db/client";
import { type Entry, InboxClient, type Transport } from "../inbox/client";
import { cleanup, describe, expect, it } from "../test/runner";
import { FileDropZone, FileImportButton, cancelFileSends, fileSend, formatFileSize, sendFiles } from "./DropZone";

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

/** A fake worker: inbox.dropFile reports progress through the notice callback, then answers or refuses. */
function fakeInbox(answer: (name: string) => Error | undefined) {
  const dropped: string[] = [];
  const listed: Entry[] = [];
  const transport = (async (request: { type: string; [key: string]: unknown }, onNotice?: (notice: { type: string; [key: string]: unknown }) => void) => {
    if (request.type === "inbox.dropFile") {
      const name = String(request["name"]);
      dropped.push(name);
      onNotice?.({ type: "inbox.progress", loaded: 50, total: 100 });
      const failure = answer(name);
      if (failure !== undefined) {
        throw failure;
      }
      const entry: Entry = { itemId: "f1", createdAtMs: 1, updatedAtMs: 1, state: "sent", reason: null, proposal: null, change: null, file: { name, media_type: "application/pdf", size: 9 } };
      listed.push(entry);

      return { type: request.type, entry, status: { full: false, retry: false } };
    }

    // As the worker lists them: what was sent waits.
    return { type: request.type, entries: [...listed], pending: [] };
  }) as Transport;

  return { inbox: new InboxClient(transport, { onErase: () => undefined }), dropped };
}

function mount(inbox: InboxClient) {
  const host = document.createElement("div");
  host.id = "drop-target";
  document.body.append(host);
  render(
    <>
      <FileImportButton inbox={inbox} />
      <FileDropZone inbox={inbox} targetId="drop-target" />
    </>,
    host,
  );

  const done = (): void => {
    render(null, host);
    host.remove();
    fileSend.value = null;
  };
  // Runs even when an assertion fails, so a failed test cannot leave its window listeners behind.
  cleanup(done);

  return { host, status: () => host.querySelector<HTMLElement>("#file-status"), done };
}

describe("the file drop", () => {
  it("formats sizes in KB and MB", () => {
    expect(formatFileSize(900, "en")).toBe("1 KB");
    expect(formatFileSize(312_456, "en")).toBe("305 KB");
    expect(formatFileSize(4.2 * 1024 * 1024, "en")).toBe("4.2 MB");
  });

  it("shows the button with its hidden picker", () => {
    const { inbox } = fakeInbox(() => undefined);
    const view = mount(inbox);
    try {
      expect(view.host.querySelector("#file-import")?.textContent).toBe("Import a file");
      expect(view.host.querySelector<HTMLInputElement>("#file-input")?.accept).toBe(".pdf,.csv,.txt,application/pdf,text/csv");
    } finally {
      view.done();
    }
  });

  it("shows the overlay while files are dragged over the view, and sends what is dropped", async () => {
    const { inbox, dropped } = fakeInbox(() => undefined);
    const view = mount(inbox);
    try {
      await settle();
      const transfer = new DataTransfer();
      transfer.items.add(new File(["%PDF-1.7"], "dragged.pdf", { type: "application/pdf" }));
      view.host.dispatchEvent(new DragEvent("dragenter", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      await settle();
      expect(view.host.querySelector("#file-drop-overlay") !== null).toBe(true);
      const drop = new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true });
      view.host.dispatchEvent(drop);
      expect(drop.defaultPrevented).toBe(true);
      await settle();
      expect(view.host.querySelector("#file-drop-overlay")).toBe(null);
      expect(dropped.join(",")).toBe("dragged.pdf");
      // A drag of text, not files, is left alone.
      const text = new DataTransfer();
      text.setData("text/plain", "hello");
      view.host.dispatchEvent(new DragEvent("dragenter", { dataTransfer: text, bubbles: true, cancelable: true }));
      await settle();
      expect(view.host.querySelector("#file-drop-overlay")).toBe(null);
    } finally {
      view.done();
    }
  });

  it("says when a file is sent and waits for the iPhone", async () => {
    const { inbox, dropped } = fakeInbox(() => undefined);
    const view = mount(inbox);
    try {
      await sendFiles(inbox, [new File(["%PDF-1.7"], "statement.pdf")]);
      await settle();
      expect(dropped.join(",")).toBe("statement.pdf");
      expect(view.status()?.dataset["state"]).toBe("sent");
      expect(view.status()?.textContent).toBe("statement.pdf is waiting for your iPhone. Open LedgerNode to import it.");
    } finally {
      view.done();
    }
  });

  it("follows the file's entry: imported says so, another result hides the line", async () => {
    const { inbox } = fakeInbox(() => undefined);
    const view = mount(inbox);
    const waiting: Entry = { itemId: "f1", createdAtMs: 1, updatedAtMs: 1, state: "sent", reason: null, proposal: null, change: null, file: { name: "statement.pdf", media_type: "application/pdf", size: 9 } };
    await sendFiles(inbox, [new File(["%PDF-1.7"], "statement.pdf")]);
    await settle(); // the list that follows a request
    expect(inbox.entries.value?.map((e) => e.itemId).join()).toBe("f1");
    expect(view.status()?.dataset["state"]).toBe("sent");
    // The phone imported it: the entry is gone and the in-memory row names it.
    inbox.entries.value = [];
    inbox.imported.value = [{ itemId: "f1", file: waiting.file!, importedAtMs: 2 }];
    await settle();
    expect(view.status()?.dataset["state"]).toBe("imported");
    expect(view.status()?.textContent).toBe("statement.pdf was imported on your iPhone.");
    // Declined instead: the Waiting chip says it, so the line goes.
    inbox.imported.value = [];
    inbox.entries.value = [{ ...waiting, state: "declined" }];
    await settle();
    expect(view.status()).toBe(null);
  });

  it("says why a file was refused, in words, for each code", async () => {
    const words: Record<string, string> = {
      too_large: "big.pdf is larger than 16 MB. Send it to your iPhone another way, such as AirDrop.",
      not_supported: "big.pdf isn't a PDF statement or a CSV file (.csv or .txt).",
      empty: "big.pdf is empty.",
      inbox_full: "big.pdf could not be sent: the server has no room for more files until your iPhone imports the waiting ones.",
      upload_failed: "big.pdf could not be sent. Drop it again.",
      something_else: "big.pdf could not be sent. Drop it again.",
    };
    for (const [code, text] of Object.entries(words)) {
      const { inbox } = fakeInbox(() => new DbError("refused", code));
      const view = mount(inbox);
      try {
        await sendFiles(inbox, [new File(["x"], "big.pdf")]);
        await settle();
        expect(view.status()?.dataset["state"]).toBe("error");
        expect(view.status()?.textContent).toBe(text);
      } finally {
        view.done();
      }
    }
  });

  it("sends several files one after another and shows the progress line while one is sent", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dropped: string[] = [];
    const transport = (async (request: { type: string; [key: string]: unknown }, onNotice?: (notice: { type: string; [key: string]: unknown }) => void) => {
      if (request.type === "inbox.dropFile") {
        dropped.push(String(request["name"]));
        onNotice?.({ type: "inbox.progress", loaded: 25, total: 100 });
        await held;

        return { type: request.type, entry: null, status: { full: false, retry: false } };
      }

      return { type: request.type, entries: [], pending: [] };
    }) as Transport;
    const inbox = new InboxClient(transport, { onErase: () => undefined });
    const view = mount(inbox);
    try {
      const sent = sendFiles(inbox, [new File(["%PDF-"], "a.pdf"), new File(["x"], "b.csv")]);
      await settle();
      expect(view.status()?.dataset["state"]).toBe("sending");
      expect(view.status()?.textContent?.startsWith("Sending a.pdf… 25%")).toBe(true);
      expect(view.host.querySelector<HTMLProgressElement>("#file-progress")?.value).toBe(25);
      expect(dropped.join(",")).toBe("a.pdf");
      release();
      await sent;
      expect(dropped.join(",")).toBe("a.pdf,b.csv");
    } finally {
      view.done();
    }
  });

  it("cancelFileSends aborts remaining files and never repopulates fileSend after lock", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dropped: string[] = [];
    const transport = (async (request: { type: string; [key: string]: unknown }) => {
      if (request.type === "inbox.dropFile") {
        dropped.push(String(request["name"]));
        await held;
        throw new Error("worker terminated");
      }

      return { type: request.type, entries: [], pending: [] };
    }) as Transport;
    const inbox = new InboxClient(transport, { onErase: () => undefined });
    const sent = sendFiles(inbox, [new File(["%PDF-"], "secret.pdf"), new File(["x"], "second.csv")]);
    await settle();
    expect(fileSend.value?.name).toBe("secret.pdf");
    cancelFileSends();
    expect(fileSend.value).toBe(null);
    release();
    await sent;
    expect(dropped).toEqual(["secret.pdf"]);
    expect(fileSend.value).toBe(null);
  });
});
