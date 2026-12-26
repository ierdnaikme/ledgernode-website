// The browser's HTTP client for spec/api.md: same origin, JSON bodies, the bearer token in the
// Authorization header, and the closed set of error codes. A response of unknown_device or
// device_revoked means this browser is no longer paired, so it triggers erasing (api.md section 3);
// network errors and 5xx never do. Responses are parsed with the strict parser.

import { type JsonObject, JsonSyntaxError, hasExactly, isObject, parseJson } from "../spec/json";
import { validUuid } from "../spec/webpair";
import type { PairStartRequest, StatusAnswer } from "../spec/webpair";
import { encodePairStartRequest, parseStatusAnswer } from "../spec/webpair";

/** The error codes of api.md section 3 that mean this browser must erase its local state. */
export const eraseCodes: ReadonlySet<string> = new Set(["unknown_device", "device_revoked"]);

/** The server answered with an error body from the closed set. */
export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

/** The server could not be reached, or answered something that is not the API. */
export class NetworkError extends Error {
  override name = "NetworkError";
}

export interface PairStartResponse {
  browserDeviceId: string;
  expiresAtMs: number;
  pairingId: string;
  token: string;
}

export type ServerState = "unclaimed" | "claimed";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

function strict(text: string): JsonObject {
  let value;
  try {
    value = parseJson(text, "reject").value;
  } catch (error) {
    throw new NetworkError(error instanceof JsonSyntaxError ? `not strict JSON: ${error.message}` : String(error));
  }
  if (!isObject(value)) {
    throw new NetworkError("the answer is not a JSON object");
  }

  return value;
}

export interface ApiOptions {
  /** Called once per erase trigger, before the request rejects. */
  onErase?: (code: string) => void;
  /** Replaces fetch, for tests. */
  fetch?: typeof fetch;
}

export class ApiClient {
  readonly #onErase: ((code: string) => void) | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: ApiOptions = {}) {
    this.#onErase = options.onErase;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Sends one request and resolves to the response; rejects with ApiError or NetworkError. */
  async request(
    method: string,
    path: string,
    options: {
      token?: string | undefined;
      body?: string;
      /** A binary body, sent as application/octet-stream (an inbox item). */
      bytes?: Uint8Array<ArrayBuffer>;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.token !== undefined) {
      headers["Authorization"] = `Bearer ${options.token}`;
    }
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (options.bytes !== undefined) {
      headers["Content-Type"] = "application/octet-stream";
    }
    let response: Response;
    try {
      response = await this.#fetch(path, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
        ...(options.bytes === undefined ? {} : { body: options.bytes }),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      throw new NetworkError(error instanceof Error ? error.message : String(error));
    }
    if (response.ok || response.status === 304) {
      return response;
    }
    let code: string | undefined;
    try {
      const body = strict(await response.text());
      code = typeof body["error"] === "string" ? body["error"] : undefined;
    } catch {
      code = undefined;
    }
    if (code === undefined) {
      throw new NetworkError(`HTTP ${response.status} without an API error body`);
    }
    if (response.status === 401 && eraseCodes.has(code)) {
      this.#onErase?.(code);
    }
    throw new ApiError(response.status, code);
  }

  async status(): Promise<ServerState> {
    const body = strict(await (await this.request("GET", "/v1/status")).text());
    const state = body["state"];
    if (!hasExactly(body, ["state"]) || (state !== "unclaimed" && state !== "claimed")) {
      throw new NetworkError("malformed status answer");
    }

    return state;
  }

  async pairStart(request: PairStartRequest): Promise<PairStartResponse> {
    const body = strict(await (await this.request("POST", "/v1/pair/start", { body: encodePairStartRequest(request) })).text());
    const { browser_device_id: deviceId, expires_at_ms: expiresAtMs, pairing_id: pairingId, token } = body;
    if (
      !hasExactly(body, ["browser_device_id", "expires_at_ms", "pairing_id", "token"]) ||
      typeof deviceId !== "string" ||
      !validUuid(deviceId) ||
      typeof expiresAtMs !== "number" ||
      typeof pairingId !== "string" ||
      !tokenPattern.test(pairingId) ||
      typeof token !== "string" ||
      !tokenPattern.test(token)
    ) {
      throw new NetworkError("malformed pair/start answer");
    }

    return { browserDeviceId: deviceId, expiresAtMs, pairingId, token };
  }

  /** The pairing session's state. A gone session rejects with ApiError pairing_expired. */
  async pairStatus(pairingId: string, token: string): Promise<StatusAnswer> {
    const response = await this.request("GET", `/v1/pair/${pairingId}/status`, { token });

    return parseStatusAnswer(await response.text());
  }

  async pairCancel(pairingId: string, token: string): Promise<void> {
    await this.request("DELETE", `/v1/pair/${pairingId}`, { token });
  }

  /**
   * The latest envelope. With the version this browser already has, a 304 answers undefined. No
   * snapshot yet rejects with ApiError no_snapshot.
   */
  async snapshot(token: string, haveVersion: number | undefined): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const response = await this.request("GET", "/v1/snapshot", {
      token,
      ...(haveVersion === undefined ? {} : { headers: { "If-None-Match": `"${haveVersion}"` } }),
    });
    if (response.status === 304) {
      return undefined;
    }

    return new Uint8Array(await response.arrayBuffer());
  }

  /** Posts an inbox item (api.md, POST /v1/inbox). Resolves to what the server stored it as. */
  async postItem(token: string, item: Uint8Array<ArrayBuffer>): Promise<{ itemId: string; receivedAtMs: number }> {
    const body = strict(await (await this.request("POST", "/v1/inbox", { token, bytes: item })).text());
    const { item_id: itemId, received_at_ms: receivedAtMs } = body;
    if (!hasExactly(body, ["item_id", "received_at_ms"]) || typeof itemId !== "string" || !validUuid(itemId) || typeof receivedAtMs !== "number") {
      throw new NetworkError("malformed POST /v1/inbox answer");
    }

    return { itemId, receivedAtMs };
  }

  /** The IDs of this browser's waiting items, oldest first (GET /v1/inbox/mine). */
  async inboxMine(token: string): Promise<string[]> {
    const body = strict(await (await this.request("GET", "/v1/inbox/mine", { token })).text());
    const items = body["items"];
    if (!hasExactly(body, ["items"]) || !Array.isArray(items)) {
      throw new NetworkError("malformed GET /v1/inbox/mine answer");
    }

    return items.map((entry) => {
      if (!isObject(entry) || !hasExactly(entry, ["item_id", "received_at_ms"]) || typeof entry["item_id"] !== "string" || !validUuid(entry["item_id"])) {
        throw new NetworkError("malformed GET /v1/inbox/mine item");
      }

      return entry["item_id"];
    });
  }

  /** Deletes this browser's waiting item (DELETE /v1/inbox/{id}); 404 not_found when there is none. */
  async withdrawItem(token: string, itemId: string): Promise<void> {
    await this.request("DELETE", `/v1/inbox/${itemId}`, { token });
  }

  /** The browser forgets itself on the server: its row is revoked. */
  async deleteSelf(token: string): Promise<void> {
    await this.request("DELETE", "/v1/devices/self", { token });
  }
}
