import { DbError } from "../db/client";
import { bytesToHex } from "../crypto/bytes";
import { eraseAll, readDevice, writeDevice } from "../keystore/idb";
import { createKeystoreHandler } from "../keystore/keystore";
import { reconnectDelaysMs } from "../net/events";
import type { Inbox } from "../spec/mirror";
import { describe, expect, it } from "../test/runner";
import { InboxClient, type Status, type Transport } from "./client";
import { listOutbox } from "../keystore/idb";
import { createInboxHandler } from "./sync";
import { deviceId, expense, installationId, unlockedKeys } from "./testkit";

/** A scripted server behind fetch: it answers the three inbox routes. */
class FakeFetch {
  readonly log: string[] = [];
  readonly items = new Map<string, Uint8Array>();
  failPosts: (Response | Error)[] = [];
  contentTypes: string[] = [];

  readonly fetch: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const path = String(input);
    this.log.push(`${method} ${path}`);
    const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method === "POST" && path === "/v1/inbox") {
      this.contentTypes.push(new Headers(init?.headers).get("Content-Type") ?? "");
      const failure = this.failPosts.shift();
      if (failure instanceof Error) {
        throw failure;
      }
      if (failure !== undefined) {
        return failure;
      }
      const body = new Uint8Array(init?.body as ArrayBuffer);
      const idStart = new TextDecoder().decode(body).indexOf('"item_id":"') + 11;
      const itemId = new TextDecoder().decode(body).slice(idStart, idStart + 36);
      this.items.set(itemId, body);

      return json(200, { item_id: itemId, received_at_ms: 1 });
    }
    if (method === "GET" && path === "/v1/inbox/mine") {
      return json(200, { items: [...this.items.keys()].map((item_id) => ({ item_id, received_at_ms: 1 })) });
    }
    if (method === "DELETE" && path.startsWith("/v1/inbox/")) {
      return this.items.delete(path.slice(10)) ? new Response(null, { status: 204 }) : json(404, { error: "not_found" });
    }

    return json(404, { error: "not_found" });
  };
}

/** The worker's inbox handler as the transport a MirrorClient would be. */
function transportOf(handler: ReturnType<typeof createInboxHandler>): Transport {
  let next = 1;

  return (async (request: { type: string }) => {
    const response = await handler.handle({ ...request, id: next++ });
    if (response === undefined) {
      throw new Error(`no handler for ${request.type}`);
    }
    if (!response.ok) {
      throw new DbError(response.error.message, response.error.code);
    }

    return response;
  }) as Transport;
}

/**
 * Waits until the only entry is sent, up to two seconds. A retry reads the database and posts, which a
 * fixed short wait misses on a busy machine.
 */
async function untilSent(): Promise<void> {
  for (let i = 0; i < 200 && (await listOutbox())[0]?.state !== "sent"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function pairedRig(options: { fetch: typeof fetch }) {
  const keys = await unlockedKeys();
  const enrolled = (await readDevice())!;
  const phone = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const phoneInbox = new Uint8Array(await crypto.subtle.exportKey("raw", phone.publicKey));
  const { stage: _stage, ...rest } = enrolled;
  await writeDevice({
    ...rest, stage: "paired", origin: "https://ln-web.example", installationId, deviceId, token: "T".repeat(43), phoneDeviceId: "99999999-8888-4777-8666-5555555555ee",
    phoneSigningPublicKey: new Uint8Array(65), phoneInboxPublicKey: phoneInbox, pairedAtMs: 1,
  });
  const handler = createInboxHandler({ keys: () => keys, fetch: options.fetch });
  const erased: string[] = [];
  const slept: number[] = [];
  const client = new InboxClient(transportOf(handler), {
    onErase: (code) => {
      erased.push(code);
    },
    sleep: async (ms) => {
      slept.push(ms);
    },
  });

  return { keys, handler, client, erased, slept };
}

describe("the inbox client and the worker's handler", () => {
  it("proposes, lists, edits and dismisses over the message protocol, with no bytes in the answers", async () => {
    const server = new FakeFetch();
    const { client } = await pairedRig({ fetch: server.fetch });
    const entry = await client.propose(expense("Corner Café", "lunch"));
    expect(entry.state).toBe("sent");
    expect(Object.keys(entry).sort().join()).toBe("change,createdAtMs,file,itemId,proposal,reason,state,updatedAtMs");
    expect(server.contentTypes).toEqual(["application/octet-stream"]);
    expect((await client.list()).map((e) => e.proposal?.transaction.note)).toEqual(["lunch"]);

    const edited = await client.edit(entry.itemId);
    expect(edited.state).toBe("withdrawn");
    expect(edited.proposal?.transaction.payee_name).toBe("Corner Café");
    const fixed = await client.propose(expense("Corner Café", "lunch, fixed"), entry.itemId);
    expect((await client.list()).map((e) => e.itemId)).toEqual([fixed.itemId]);
    await client.dismiss(fixed.itemId).catch(() => undefined); // sent: dismiss is not offered
    expect((await client.list()).length).toBe(1);
    expect((await listOutbox()).length).toBe(1);
    await eraseAll();
  });

  it("is locked until the keys are there, and refuses an unpaired browser", async () => {
    const server = new FakeFetch();
    await unlockedKeys(); // enrolled, not paired
    const handler = createInboxHandler({ keys: () => undefined, fetch: server.fetch });
    const locked = new InboxClient(transportOf(handler), { onErase: () => undefined });
    await expect(locked.list()).rejects.toThrow("locked");
    const keys = await unlockedKeys();
    const unpaired = new InboxClient(transportOf(createInboxHandler({ keys: () => keys, fetch: server.fetch })), { onErase: () => undefined });
    await expect(unpaired.list()).rejects.toThrow("not paired");
    await eraseAll();
  });

  it("tells the app to erase when the server answers device_revoked or unknown_device", async () => {
    for (const code of ["device_revoked", "unknown_device"]) {
      const server = new FakeFetch();
      const { client, erased } = await pairedRig({ fetch: server.fetch });
      server.failPosts = [new Response(JSON.stringify({ error: code }), { status: 401, headers: { "Content-Type": "application/json" } })];
      await expect(client.propose(expense())).rejects.toThrow();
      expect(erased).toEqual([code]);
    }
    await eraseAll();
  });

  it("revoking or wiping (the erase path the app then runs) empties the outbox", async () => {
    const server = new FakeFetch();
    const { client, erased } = await pairedRig({ fetch: server.fetch });
    await client.propose(expense("One"));
    await client.propose(expense("Two"));
    expect((await listOutbox()).length).toBe(2);
    server.failPosts = [new Response(JSON.stringify({ error: "device_revoked" }), { status: 401, headers: { "Content-Type": "application/json" } })];
    await expect(client.propose(expense("Three"))).rejects.toThrow();
    expect(erased).toEqual(["device_revoked"]);
    // The app answers with keystore.erase, as it does on every other route.
    const keystore = createKeystoreHandler();
    const response = await keystore.handle({ id: 1, type: "keystore.erase" });
    expect(response && response.ok).toBe(true);
    expect(await listOutbox()).toEqual([]);
    expect(await readDevice()).toBe(undefined);
  });

  it("after an ingest it applies the results, reconciles, and retries on the event stream's back-off", async () => {
    const server = new FakeFetch();
    const { client, slept } = await pairedRig({ fetch: server.fetch });
    const entry = await client.propose(expense("Applied Shop"));
    const applied = (await listOutbox())[0]!;
    expect(entry.state).toBe("sent");
    const inbox: Inbox = {
      accepts: ["transaction.create.v1"],
      outcomes: [{ browser_device_id: deviceId, decided_at_ms: 1, item_id: applied.itemId, outcome: "applied", reason: null, transaction_id: "TX" }],
    };
    await client.afterIngest(inbox);
    expect(await listOutbox()).toEqual([]); // applied: the record is gone

    // A post that fails to reach the server: queued, and the retry waits for the first back-off delay.
    server.failPosts = [new TypeError("offline")];
    await client.propose(expense("Offline Shop"));
    await untilSent();
    expect(slept[0]).toBe(reconnectDelaysMs[0]);
    // The timer's reconcile posted the same bytes: it is sent now.
    expect((await listOutbox())[0]!.state).toBe("sent");
    const retried = (await listOutbox())[0]!;
    expect(bytesToHex(retried.item)).toBe(bytesToHex(server.items.get(retried.itemId)!));
    client.stop();
    await eraseAll();
  });

  it("reports the full state to the UI and does not retry it on the timer", async () => {
    const server = new FakeFetch();
    const { client, slept } = await pairedRig({ fetch: server.fetch });
    server.failPosts = [new Response(JSON.stringify({ error: "inbox_full" }), { status: 409, headers: { "Content-Type": "application/json" } })];
    const entry = await client.propose(expense());
    expect(entry.state).toBe("queued");
    const status: Status = client.status.value;
    expect(status).toEqual({ full: true, retry: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(slept.length).toBe(0);
    await client.afterIngest(null); // the next ingest posts it again
    expect(client.status.value).toEqual({ full: false, retry: false });
    expect((await listOutbox())[0]!.state).toBe("sent");
    client.stop();
    await eraseAll();
  });

  it("walks the back-off 1, 2, 5, 10 and 30 seconds (30 repeating) while the server stays unreachable, then stops after a success", async () => {
    const server = new FakeFetch();
    const { client, slept } = await pairedRig({ fetch: server.fetch });
    server.failPosts = [new TypeError("down"), new TypeError("down"), new TypeError("down"), new TypeError("down"), new TypeError("down"), new TypeError("down"), new TypeError("down")];
    await client.propose(expense());
    await untilSent();
    expect(slept).toEqual([...reconnectDelaysMs, 30000, 30000]); // seven failures: each one is followed by a wait, and the 30 s step repeats
    expect((await listOutbox())[0]!.state).toBe("sent");
    client.stop();
    await eraseAll();
  });
});
