import { describe, expect, it } from "../test/runner";
import { DbError } from "../db/client";
import { eraseAll, type PairedDevice, readMirror, writeMirror } from "../keystore/idb";
import { MirrorError, type MirrorClient } from "../mirror/client";
import { ApiClient, ApiError, NetworkError } from "./api";
import { Sync, type SyncState } from "./sync";

function answer(status: number, body: string): Response {
  return new Response(status === 204 || status === 304 ? null : body, { status, headers: { "Content-Type": "application/json" } });
}

/** A client over a fake fetch that records each request and answers from the given function. */
function client(reply: (method: string, path: string, init: RequestInit) => Response | Promise<Response>) {
  const seen: { method: string; path: string; headers: Record<string, string>; body: string | undefined }[] = [];
  const erased: string[] = [];
  const api = new ApiClient({
    onErase: (code) => erased.push(code),
    fetch: async (input, init = {}) => {
      const method = init.method ?? "GET";
      const path = String(input);
      seen.push({ method, path, headers: { ...(init.headers as Record<string, string>) }, body: init.body as string | undefined });

      return reply(method, path, init);
    },
  });

  return { api, seen, erased };
}

const token = "A".repeat(42) + "E";

describe("net/api", () => {
  it("reads the server state strictly", async () => {
    expect(await client(() => answer(200, '{"state":"claimed"}')).api.status()).toBe("claimed");
    await expect(client(() => answer(200, '{"state":"claimed","x":1}')).api.status()).rejects.toThrow("malformed");
    await expect(client(() => answer(200, '{"state":"claimed","state":"claimed"}')).api.status()).rejects.toThrow("strict JSON");
  });

  it("sends the bearer token and the canonical pair/start body", async () => {
    const { api, seen } = client(() =>
      answer(200, `{"browser_device_id":"11111111-2222-4333-8444-5555555555aa","expires_at_ms":5,"pairing_id":"${token}","token":"${token}"}`),
    );
    const started = await api.pairStart({ browser_label: "Chrome on Mac", browser_recipient_public_key: "r", browser_signing_public_key: "s" });
    expect(started.pairingId).toBe(token);
    expect(seen[0]?.body).toBe(
      '{"browser_label":"Chrome on Mac","browser_recipient_public_key":"r","browser_signing_public_key":"s","protocol":"ln-web-pair","v":1}',
    );
    expect(seen[0]?.headers["Content-Type"]).toBe("application/json");
    await api.deleteSelf(token);
    expect(seen[1]?.headers["Authorization"]).toBe(`Bearer ${token}`);
    expect(seen[1]?.method).toBe("DELETE");
    expect(seen[1]?.path).toBe("/v1/devices/self");
  });

  it("maps error bodies to ApiError, and erases only on unknown_device and device_revoked", async () => {
    for (const [status, code, erase] of [
      [401, "unknown_device", true],
      [401, "device_revoked", true],
      [500, "unknown_device", false],
      [400, "device_revoked", false],
      [401, "unauthorized", false],
      [404, "pairing_expired", false],
      [429, "rate_limited", false],
      [500, "internal", false],
    ] as const) {
      const { api, erased } = client(() => answer(status, `{"error":"${code}"}`));
      let error: unknown;
      try {
        await api.deleteSelf(token);
      } catch (caught) {
        error = caught;
      }
      expect(error instanceof ApiError && error.code === code && error.status === status).toBe(true);
      expect(erased).toEqual(erase ? [code] : []);
    }
  });

  it("never erases on a network error or a body that is not the API's", async () => {
    const offline = client(() => {
      throw new TypeError("Failed to fetch");
    });
    await expect(offline.api.status()).rejects.toThrow("Failed to fetch");
    expect(offline.erased).toEqual([]);
    const proxy = client(() => new Response("<html>bad gateway</html>", { status: 502 }));
    let error: unknown;
    try {
      await proxy.api.status();
    } catch (caught) {
      error = caught;
    }
    expect(error instanceof NetworkError).toBe(true);
    expect(proxy.erased).toEqual([]);
  });

  it("re-reads IndexedDB before ingest so a second tab cannot roll back highestVersion (F-02)", async () => {
    await eraseAll();
    const env11 = new Uint8Array([11]);
    const env12 = new Uint8Array([12]);
    const env14 = new Uint8Array([14]);
    await writeMirror({ highestVersion: 11, envelope: env11, envelopeVersion: 11, createdAtMs: 1100, interfaceLanguage: "en" });

    const seenHighest: number[] = [];
    const states: SyncState[] = [];
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const fakeClient = {
      installPairedSession: async () => undefined,
      ingest: async (envelope: Uint8Array, opts: { highestVersion: number }) => {
        seenHighest.push(opts.highestVersion);
        const ver = envelope[0]!;
        if (ver < opts.highestVersion) {
          throw new MirrorError(new DbError("rollback", "version.rollback", { details: { highestVersion: opts.highestVersion } }));
        }
        return {
          noOp: false,
          version: ver,
          highestVersion: Math.max(opts.highestVersion, ver),
          createdAtMs: ver * 100,
          minor: 2,
          interfaceLanguage: "en",
          baseCurrency: "EUR",
          rowCounts: {},
          mismatches: [],
          envelopeLength: envelope.length,
          contentLength: 10,
          timings: {},
          inbox: null,
        };
      },
    } as unknown as MirrorClient;
    const fakeApi = {
      snapshot: async () => env12,
      request: async () => {
        // Keep the event stream from spinning.
        throw new ApiError(401, "device_revoked");
      },
    } as unknown as ApiClient;
    const device = {
      stage: "paired",
      installationId: "inst-1",
      deviceId: "dev-1",
      token,
      phoneSigningPublicKey: new Uint8Array(65),
    } as unknown as PairedDevice;

    const tabB = new Sync({
      api: fakeApi,
      client: fakeClient,
      device,
      onState: (s) => {
        states.push(s);
        if (s.error === "version.rollback") {
          resolveDone();
        }
      },
      onErase: () => undefined,
    });
    await tabB.start();
    // Tab A advances the stored mirror to version 14 while Tab B is open at 11.
    await writeMirror({ highestVersion: 14, envelope: env14, envelopeVersion: 14, createdAtMs: 1400, interfaceLanguage: "en" });
    tabB.refresh();
    await donePromise;
    tabB.stop();

    // First ingest was cached env11 at start; second ingest saw floor 14 from IDB and rejected env12.
    expect(seenHighest).toEqual([11, 14]);
    expect(states[states.length - 1]?.error).toBe("version.rollback");
    const stored = await readMirror();
    expect(stored?.highestVersion).toBe(14);
    expect(stored?.envelopeVersion).toBe(14);
    await eraseAll();
  });

  it("persists highestVersion even before any snapshot has succeeded, and skips empty cache at start (F-03)", async () => {
    await eraseAll();
    const env20 = new Uint8Array([20]);
    const env19 = new Uint8Array([19]);
    const seenCalls: { ver: number; highest: number }[] = [];

    const makeSync = (nextEnvelope: Uint8Array<ArrayBuffer>, failAt20: boolean, onError: (code: string | undefined) => void) => {
      const fakeClient = {
        installPairedSession: async () => undefined,
        ingest: async (envelope: Uint8Array, opts: { highestVersion: number }) => {
          const ver = envelope[0] ?? 0;
          seenCalls.push({ ver, highest: opts.highestVersion });
          if (ver < opts.highestVersion) {
            throw new MirrorError(new DbError("rollback", "version.rollback", { details: { highestVersion: opts.highestVersion } }));
          }
          if (failAt20 && ver === 20) {
            // Failed after step 5: reports highestVersion = 20.
            throw new MirrorError(new DbError("constraint", "mirror.constraint", { details: { highestVersion: 20 } }));
          }
          return {
            noOp: false,
            version: ver,
            highestVersion: Math.max(opts.highestVersion, ver),
            createdAtMs: ver * 100,
            minor: 2,
            interfaceLanguage: "en",
            baseCurrency: "EUR",
            rowCounts: {},
            mismatches: [],
            envelopeLength: envelope.length,
            contentLength: 10,
            timings: {},
            inbox: null,
          };
        },
      } as unknown as MirrorClient;
      const fakeApi = {
        snapshot: async () => nextEnvelope,
        request: async () => {
          throw new ApiError(401, "device_revoked");
        },
      } as unknown as ApiClient;
      const device = {
        stage: "paired",
        installationId: "inst-1",
        deviceId: "dev-1",
        token,
        phoneSigningPublicKey: new Uint8Array(65),
      } as unknown as PairedDevice;

      return new Sync({
        api: fakeApi,
        client: fakeClient,
        device,
        onState: (s) => {
          if (s.error !== undefined) {
            onError(s.error);
          }
        },
        onErase: () => undefined,
      });
    };

    // First session: no cached mirror; v20 fails after step 5.
    let firstDone!: () => void;
    const p1 = new Promise<void>((r) => {
      firstDone = r;
    });
    let firstErr: string | undefined;
    const s1 = makeSync(env20, true, (code) => {
      firstErr = code;
      firstDone();
    });
    await s1.start();
    s1.refresh();
    await p1;
    s1.stop();
    expect(firstErr).toBe("mirror.constraint");
    const afterFirst = await readMirror();
    expect(afterFirst?.highestVersion).toBe(20);
    expect(afterFirst?.envelopeVersion).toBe(0);
    expect(afterFirst?.envelope.byteLength).toBe(0);

    // Reloaded session: start() skips ingesting the empty cache, then v19 is refused as rollback.
    let secondDone!: () => void;
    const p2 = new Promise<void>((r) => {
      secondDone = r;
    });
    let secondErr: string | undefined;
    const s2 = makeSync(env19, false, (code) => {
      secondErr = code;
      secondDone();
    });
    await s2.start();
    expect(seenCalls.length).toBe(1);
    s2.refresh();
    await p2;
    s2.stop();
    expect(secondErr).toBe("version.rollback");
    expect(seenCalls).toEqual([
      { ver: 20, highest: 0 },
      { ver: 19, highest: 20 },
    ]);
    await eraseAll();
  });
});
