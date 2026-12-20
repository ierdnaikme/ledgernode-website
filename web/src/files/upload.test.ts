import { bytesToHex, utf8 } from "../crypto/bytes";
import { ApiError, NetworkError } from "../net/api";
import { maxFileSize } from "../spec/file";
import { describe, expect, it } from "../test/runner";
import { openFile } from "./body";
import { FileDropError, type FileUploader, decideMediaType, nameToSend, prepareFileDrop } from "./upload";

const installationId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const itemId = "0f8fad5b-d9cb-469f-a165-70867728950e";

/** A Blob stand-in that records which bytes were read. */
function recordingFile(size: number, head: Uint8Array): { file: Blob; reads: string[] } {
  const reads: string[] = [];
  const blob = {
    size,
    slice(start: number, end: number) {
      reads.push(`slice ${String(start)}-${String(end)}`);
      return new Blob([head.slice(start, end)]);
    },
    arrayBuffer() {
      reads.push("all");
      return Promise.resolve(new ArrayBuffer(size));
    },
  };

  return { file: blob as unknown as Blob, reads };
}

const noUpload: FileUploader = () => Promise.reject(new Error("must not upload"));

async function dropCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof FileDropError) {
      return error.code;
    }
    throw error;
  }

  return "sent";
}

describe("deciding a dropped file's type (inbox.md 7.6, trap 25)", () => {
  it("is a PDF when it starts with %PDF-, whatever its name", () => {
    expect(decideMediaType(utf8("%PDF-1.7"), "statement.pdf")).toBe("application/pdf");
    expect(decideMediaType(utf8("%PDF-1.7"), "export.csv")).toBe("application/pdf");
    expect(decideMediaType(utf8("%PDF-"), "noextension")).toBe("application/pdf");
  });

  it("is a CSV file when it is named .csv or .txt in any case, whatever its encoding", () => {
    expect(decideMediaType(utf8("Date,Amount"), "bank.csv")).toBe("text/csv");
    expect(decideMediaType(new Uint8Array([0x44, 0xe4, 0x74]), "Ums\u00e4tze.CSV")).toBe("text/csv");
    expect(decideMediaType(utf8("a;b"), "export.TXT")).toBe("text/csv");
  });

  it("refuses anything else", () => {
    expect(decideMediaType(utf8("PK\u0003\u0004"), "statement.xlsx")).toBe(null);
    expect(decideMediaType(utf8("%PDX-"), "statement.pdf")).toBe(null);
    expect(decideMediaType(utf8("\n%PDF-"), "statement.pdf")).toBe(null);
    expect(decideMediaType(new Uint8Array(0), "a.pdf")).toBe(null);
  });
});

describe("the name a file is sent with", () => {
  it("is the file's own name in NFC", () => {
    expect(nameToSend("Cafe\u0301.csv", "text/csv")).toBe("Caf\u00e9.csv");
    expect(nameToSend("statement-2026-10.pdf", "application/pdf")).toBe("statement-2026-10.pdf");
  });

  it("falls back to file.pdf or file.csv when the name breaks a text rule", () => {
    expect(nameToSend("a\u202Efdp.exe", "application/pdf")).toBe("file.pdf");
    expect(nameToSend("x".repeat(256), "text/csv")).toBe("file.csv");
    expect(nameToSend("   ", "text/csv")).toBe("file.csv");
  });
});

describe("preparing a dropped file", () => {
  it("refuses an empty file and one over 16 MiB from the size alone, before reading it", async () => {
    for (const [size, code] of [[0, "empty"], [maxFileSize + 1, "too_large"]] as const) {
      const { file, reads } = recordingFile(size, utf8("%PDF-"));
      expect(await dropCode(() => prepareFileDrop({ file, name: "a.pdf", installationId }, noUpload, () => undefined))).toBe(code);
      expect(reads.length).toBe(0);
    }
  });

  it("refuses a file that is neither a PDF nor a CSV file after reading only its first bytes", async () => {
    const { file, reads } = recordingFile(1000, utf8("PK\u0003\u0004 zip"));
    expect(await dropCode(() => prepareFileDrop({ file, name: "statement.xlsx", installationId }, noUpload, () => undefined))).toBe("not_supported");
    expect(reads.join(",")).toBe("slice 0-5");
  });

  it("seals with a fresh key, uploads with progress under the item ID, and returns a proposal that opens the body", async () => {
    const plaintext = utf8("%PDF-1.7\nhello\n");
    const uploads: { itemId: string; body: Uint8Array }[] = [];
    const progress: string[] = [];
    const upload: FileUploader = (id, body, onProgress) => {
      uploads.push({ itemId: id, body });
      onProgress(10, body.length);
      onProgress(body.length, body.length);

      return Promise.resolve();
    };
    const dropped = await prepareFileDrop({ file: new Blob([plaintext]), name: "Cafe\u0301.pdf", installationId, itemId }, upload, (loaded, total) => {
      progress.push(`${String(loaded)}/${String(total)}`);
    });
    expect(dropped.itemId).toBe(itemId);
    expect(uploads.length).toBe(1);
    expect(uploads[0]!.itemId).toBe(itemId);
    expect(progress.join(",")).toBe(`10/${String(plaintext.length + 24)},${String(plaintext.length + 24)}/${String(plaintext.length + 24)}`);
    expect(dropped.file.name).toBe("Caf\u00e9.pdf");
    expect(dropped.file.media_type).toBe("application/pdf");
    expect(dropped.file.size).toBe(plaintext.length);
    const opened = await openFile(uploads[0]!.body as Uint8Array<ArrayBuffer>, dropped.file, itemId, installationId);
    expect(bytesToHex(opened)).toBe(bytesToHex(plaintext));
  });

  it("maps the upload's failures: inbox_full, anything else that may pass, and an erase code", async () => {
    const pdf = () => new Blob([utf8("%PDF-1.7")]);
    const failing = (error: Error): FileUploader => () => Promise.reject(error);
    expect(await dropCode(() => prepareFileDrop({ file: pdf(), name: "a.pdf", installationId }, failing(new ApiError(409, "inbox_full")), () => undefined))).toBe("inbox_full");
    expect(await dropCode(() => prepareFileDrop({ file: pdf(), name: "a.pdf", installationId }, failing(new NetworkError("offline")), () => undefined))).toBe("upload_failed");
    expect(await dropCode(() => prepareFileDrop({ file: pdf(), name: "a.pdf", installationId }, failing(new ApiError(422, "invalid_payload")), () => undefined))).toBe("upload_failed");
    let erased = "";
    try {
      await prepareFileDrop({ file: pdf(), name: "a.pdf", installationId }, failing(new ApiError(401, "device_revoked")), () => undefined);
    } catch (error) {
      erased = error instanceof ApiError ? error.code : "other";
    }
    expect(erased).toBe("device_revoked");
  });
});
