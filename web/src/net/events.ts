// The live notices (spec/api.md section 5): Server-Sent Events read over a streaming fetch, so the
// bearer token travels in the Authorization header and never in a cookie or a URL. The server sends
// nothing on connect, so the caller fetches the snapshot after every (re)connect (onOpen).

import { ApiError, NetworkError, type ApiClient } from "./api";

/** Maximum bytes buffered for a single SSE frame before dropping and reconnecting. */
export const maxFrameBytes = 64 * 1024;

/** Reconnect delays after a stream ends or fails: 1, 2, 5, 10, then 30 seconds. */
export const reconnectDelaysMs: readonly number[] = [1000, 2000, 5000, 10000, 30000];

export interface EventHandlers {
  /** The stream is open; fetch the snapshot, since one may have been published meanwhile. */
  onOpen(): void;
  onSnapshotPublished(version: number): void;
  /** device.revoked or installation.wiped: an erase trigger. The stream does not reconnect. */
  onErase(event: "device.revoked" | "installation.wiped"): void;
}

export interface EventOptions {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

export interface EventStream {
  close(): void;
}

interface Frame {
  event: string;
  data: string;
}

/** Splits an SSE text stream into frames. Comment lines (": ping") and unknown fields are skipped. */
export class FrameParser {
  #buffer = "";
  #event = "";
  #data: string[] = [];
  #dataLength = 0;

  push(text: string): Frame[] {
    if (this.#buffer.length + text.length > maxFrameBytes) {
      this.#buffer = "";
      this.#event = "";
      this.#data = [];
      this.#dataLength = 0;
      throw new NetworkError("SSE frame exceeded size limit");
    }
    this.#buffer += text;
    const frames: Frame[] = [];
    for (;;) {
      const end = this.#buffer.indexOf("\n");
      if (end < 0) {
        return frames;
      }
      const line = this.#buffer.slice(0, end).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(end + 1);
      if (line === "") {
        if (this.#event !== "" || this.#data.length > 0) {
          frames.push({ event: this.#event === "" ? "message" : this.#event, data: this.#data.join("\n") });
        }
        this.#event = "";
        this.#data = [];
        this.#dataLength = 0;
        continue;
      }
      if (line.startsWith(":")) {
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") {
        this.#event = value;
      } else if (field === "data") {
        this.#dataLength += value.length;
        if (this.#dataLength > maxFrameBytes) {
          this.#buffer = "";
          this.#event = "";
          this.#data = [];
          this.#dataLength = 0;
          throw new NetworkError("SSE frame exceeded size limit");
        }
        this.#data.push(value);
      }
    }
  }
}

function versionOf(data: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(data);
    const version = (parsed as { version?: unknown }).version;

    return typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keeps one event stream open until close() or an erase trigger. An unknown_device or
 * device_revoked answer goes through the ApiClient's own erase trigger and ends the loop too.
 */
export function openEvents(api: ApiClient, token: string, handlers: EventHandlers, options: EventOptions = {}): EventStream {
  const delays = options.delaysMs ?? reconnectDelaysMs;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const abort = new AbortController();
  let closed = false;

  const run = async () => {
    let attempt = 0;
    while (!closed) {
      let ended: "erase" | "retry" = "retry";
      try {
        const response = await api.request("GET", "/v1/events", { token, signal: abort.signal });
        const body = response.body;
        if (body === null) {
          throw new Error("the event stream has no body");
        }
        attempt = 0;
        handlers.onOpen();
        const reader = body.pipeThrough(new TextDecoderStream()).getReader();
        const parser = new FrameParser();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || closed) {
            break;
          }
          for (const frame of parser.push(value)) {
            if (frame.event === "snapshot.published") {
              const version = versionOf(frame.data);
              if (version !== undefined) {
                handlers.onSnapshotPublished(version);
              }
            } else if (frame.event === "device.revoked" || frame.event === "installation.wiped") {
              ended = "erase";
              closed = true;
              handlers.onErase(frame.event);
              break;
            }
          }
          if (ended === "erase") {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      } catch (error) {
        if (error instanceof ApiError && (error.code === "unknown_device" || error.code === "device_revoked")) {
          // The ApiClient already fired its erase trigger.
          closed = true;
        }
      }
      if (closed || ended === "erase") {
        return;
      }
      await sleep(delays[Math.min(attempt, delays.length - 1)] ?? 30000);
      attempt++;
    }
  };
  void run();

  return {
    close() {
      closed = true;
      abort.abort();
    },
  };
}
