import { h, render } from "preact";
import { SyncLine, staleDays, staleThresholdMs, syncedAt } from "../app/SyncLine";
import type { Loaded } from "./sync";
import { describe, expect, it } from "../test/runner";
import { ApiClient, NetworkError } from "./api";
import { FrameParser, maxFrameBytes, openEvents } from "./events";

describe("net/events", () => {
  it("parses the spec's frames across arbitrary chunk boundaries and skips pings", () => {
    const stream = ': ping\n\nevent: snapshot.published\ndata: {"version":7}\n\n: ping\n\nevent: device.revoked\ndata: {}\n\n';
    for (const size of [1, 3, 7, stream.length]) {
      const parser = new FrameParser();
      const frames = [];
      for (let i = 0; i < stream.length; i += size) {
        frames.push(...parser.push(stream.slice(i, i + size)));
      }
      expect(frames).toEqual([
        { event: "snapshot.published", data: '{"version":7}' },
        { event: "device.revoked", data: "{}" },
      ]);
    }
  });

  it("accepts CRLF line endings", () => {
    expect(new FrameParser().push('event: installation.wiped\r\ndata: {}\r\n\r\n')).toEqual([{ event: "installation.wiped", data: "{}" }]);
  });

  it("rejects oversized SSE lines and multi-line data frames", () => {
    const parser = new FrameParser();
    expect(() => parser.push("x".repeat(maxFrameBytes + 1))).toThrow("exceeded size limit");
    const multi = new FrameParser();
    const chunk = `data: ${"a".repeat(20 * 1024)}\n`;
    multi.push(chunk);
    multi.push(chunk);
    multi.push(chunk);
    let caught: unknown;
    try {
      multi.push(chunk);
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof NetworkError).toBe(true);
  });

  it("reconnects with the spec's delays, calls onOpen each time, and stops on an erase event", async () => {
    let connects = 0;
    const sleeps: number[] = [];
    const encoder = new TextEncoder();
    const api = new ApiClient({
      fetch: async () => {
        connects++;
        const body = connects < 4 ? ': ping\n\n' : 'event: snapshot.published\ndata: {"version":3}\n\nevent: installation.wiped\ndata: {}\n\n';

        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(body));
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    const seen: string[] = [];
    await new Promise<void>((resolve) => {
      openEvents(
        api,
        "token",
        {
          onOpen: () => seen.push("open"),
          onSnapshotPublished: (version) => seen.push(`snapshot ${version}`),
          onErase: (event) => {
            seen.push(event);
            resolve();
          },
        },
        {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
    });
    expect(seen).toEqual(["open", "open", "open", "open", "snapshot 3", "installation.wiped"]);
    // Each stream here ends after connecting, so the backoff restarts at 1 s every time.
    expect(sleeps).toEqual([1000, 1000, 1000]);
  });

  it("backs off 1, 2, 5, 10, then 30 seconds while the server is unreachable", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const api = new ApiClient({
      fetch: async () => {
        attempts++;
        throw new TypeError("Failed to fetch");
      },
    });
    let stream: { close(): void } | undefined;
    await new Promise<void>((resolve) => {
      stream = openEvents(api, "token", { onOpen: () => undefined, onSnapshotPublished: () => undefined, onErase: () => undefined }, {
        sleep: async (ms) => {
          sleeps.push(ms);
          if (sleeps.length === 7) {
            stream?.close();
            resolve();
          }
        },
      });
    });
    expect(sleeps).toEqual([1000, 2000, 5000, 10000, 30000, 30000, 30000]);
    expect(attempts >= 7).toBe(true);
  });

  it("formats the sync time in the snapshot's language", () => {
    const now = new Date(2026, 9, 25, 18, 0);
    const today = new Date(2026, 9, 25, 14, 32).getTime();
    expect(syncedAt(today, "en", now)).toBe(new Intl.DateTimeFormat("en", { timeStyle: "short" }).format(today));
    const earlier = new Date(2026, 9, 20, 9, 5).getTime();
    expect(syncedAt(earlier, "de", now)).toBe(new Intl.DateTimeFormat("de", { dateStyle: "medium", timeStyle: "short" }).format(earlier));
  });

  it("renders a warning with age when the snapshot is older than a day (F-06)", () => {
    const now = new Date(2026, 9, 25, 18, 0);
    const freshMs = now.getTime() - (staleThresholdMs - 1000);
    const oneDayMs = now.getTime() - staleThresholdMs;
    const threeDaysMs = now.getTime() - 3 * staleThresholdMs - 3600_000;

    expect(staleDays(freshMs, now.getTime())).toBe(null);
    expect(staleDays(oneDayMs, now.getTime())).toBe(1);
    expect(staleDays(threeDaysMs, now.getTime())).toBe(3);

    const makeLoaded = (createdAtMs: number): Loaded => ({
      version: 1,
      createdAtMs,
      minor: 2,
      interfaceLanguage: "en",
      baseCurrency: "EUR",
      rowCounts: {},
      mismatches: [],
      envelopeLength: 10,
      contentLength: 10,
      timings: {},
      accepts: [],
      source: "server",
    });

    const host = document.createElement("div");
    document.body.append(host);
    try {
      render(h(SyncLine, { state: { loaded: makeLoaded(freshMs), error: undefined, offline: false }, now }), host);
      const freshEl = host.querySelector("#synced-at")!;
      expect(freshEl.className).toBe("outcome ok");
      expect(freshEl.getAttribute("data-stale")).toBe(null);
      expect(freshEl.textContent ?? "").not.toContain("ago");

      render(h(SyncLine, { state: { loaded: makeLoaded(oneDayMs), error: undefined, offline: false }, now }), host);
      const oneDayEl = host.querySelector("#synced-at")!;
      expect(oneDayEl.className).toBe("outcome warn");
      expect(oneDayEl.getAttribute("data-stale")).toBe("true");
      expect(oneDayEl.textContent ?? "").toContain("(1 day ago)");

      render(h(SyncLine, { state: { loaded: makeLoaded(threeDaysMs), error: undefined, offline: false }, now }), host);
      const threeDayEl = host.querySelector("#synced-at")!;
      expect(threeDayEl.className).toBe("outcome warn");
      expect(threeDayEl.getAttribute("data-stale")).toBe("true");
      expect(threeDayEl.textContent ?? "").toContain("(3 days ago)");
    } finally {
      render(null, host);
      host.remove();
    }
  });
});
