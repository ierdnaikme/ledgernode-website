// Main-thread wrapper around the SQLite worker.
import type { ForeignKeyViolation, LoadStatement, Notice, OkResponse, Response, SqlParams, SqlValue } from "./protocol";

/** An error response from the worker. `code` is SQLite's result-code name when there is one. */
export class DbError extends Error {
  readonly code: string | undefined;
  /** For a failed `load`: which statement failed, and which row of it if it was a row batch. */
  readonly statementIndex: number | undefined;
  readonly rowIndex: number | undefined;
  /** For a `load` that failed the foreign-key check at the end. */
  readonly foreignKey: ForeignKeyViolation | undefined;
  /** Every violation of that check, in SQLite's order. */
  readonly foreignKeys: readonly ForeignKeyViolation[] | undefined;
  /** Structured values the worker attached to the error, for catalog messages. */
  readonly details: Readonly<Record<string, string | number>> | undefined;

  constructor(
    message: string,
    code?: string,
    location: {
      statementIndex?: number;
      rowIndex?: number;
      foreignKey?: ForeignKeyViolation;
      foreignKeys?: readonly ForeignKeyViolation[];
      details?: Readonly<Record<string, string | number>>;
    } = {},
  ) {
    super(message);
    this.name = "DbError";
    this.code = code;
    this.statementIndex = location.statementIndex;
    this.rowIndex = location.rowIndex;
    this.foreignKey = location.foreignKey;
    this.foreignKeys = location.foreignKeys;
    this.details = location.details;
  }
}

export interface QueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly SqlValue[])[];
}

interface Pending {
  resolve(response: Response): void;
  reject(error: Error): void;
}

/** A response has an `ok` field; any other message from the worker is a notice. */
function isResponse(message: Response | Notice): message is Response {
  return typeof (message as { ok?: unknown }).ok === "boolean";
}

export class DbClient {
  readonly #worker: Worker;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Map<number, (notice: Notice) => void>();
  #nextId = 1;
  #failure: Error | undefined;

  /** `worker` lets a subclass supply a different worker script that speaks the same protocol. */
  constructor(worker?: Worker) {
    // The default URL resolves next to whichever bundle loaded this code.
    this.#worker = worker ?? new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    this.#worker.onmessage = (event: MessageEvent<Response | Notice>) => {
      const message = event.data;
      if (!isResponse(message)) {
        // Not a response: hand it to the listener of the request it belongs to, if one is waiting.
        this.#listeners.get(message.id)?.(message);

        return;
      }
      const response = message;
      const pending = this.#pending.get(response.id);
      if (pending !== undefined) {
        this.#pending.delete(response.id);
        pending.resolve(response);
      }
    };
    this.#worker.onerror = (event: ErrorEvent) => {
      event.preventDefault();
      this.#fail(new Error(`worker error: ${event.message === "" ? "failed to load or run" : event.message}`));
    };
    this.#worker.onmessageerror = () => {
      this.#fail(new Error("worker message could not be deserialized"));
    };
  }

  #fail(error: Error): void {
    this.#failure = error;
    for (const pending of this.#pending.values()) {
      pending.reject(error);
    }
    this.#pending.clear();
    this.#listeners.clear();
  }

  /**
   * Sends a request and resolves to its ok response, or rejects with a DbError. A subclass can send
   * further request types (naming the response type R) and transfer buffers. `onNotice` receives
   * the worker's non-response messages for this request (progress reports) until it settles.
   */
  protected send<R extends { readonly type: string } = OkResponse>(
    request: { readonly type: string; readonly [key: string]: unknown },
    transfer: Transferable[] = [],
    onNotice?: (notice: Notice) => void,
  ): Promise<R> {
    if (this.#failure !== undefined) {
      return Promise.reject(this.#failure);
    }
    const id = this.#nextId++;

    if (onNotice !== undefined) {
      this.#listeners.set(id, onNotice);
    }

    return new Promise<Response>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#worker.postMessage({ ...request, id }, transfer);
    }).finally(() => {
      this.#listeners.delete(id);
    }).then((response) => {
      if (!response.ok) {
        const { message, code, statementIndex, rowIndex, foreignKey, foreignKeys, details } = response.error;
        throw new DbError(message, code, {
          ...(statementIndex === undefined ? {} : { statementIndex }),
          ...(rowIndex === undefined ? {} : { rowIndex }),
          ...(foreignKey === undefined ? {} : { foreignKey }),
          ...(foreignKeys === undefined ? {} : { foreignKeys }),
          ...(details === undefined ? {} : { details }),
        });
      }

      return response as unknown as R;
    });
  }

  /**
   * Runs the statements in one transaction, with foreign keys checked at the end; resolves to the
   * number of rows changed. A `{ sql, rows }` item runs its statement once per row.
   */
  async load(statements: readonly LoadStatement[]): Promise<number> {
    const response = await this.send({ type: "load", statements });
    if (response.type !== "load") {
      throw new Error(`unexpected ${response.type} response to load`);
    }

    return response.changes;
  }

  async query(sql: string, params?: SqlParams): Promise<QueryResult> {
    const response = await this.send(params === undefined ? { type: "query", sql } : { type: "query", sql, params });
    if (response.type !== "query") {
      throw new Error(`unexpected ${response.type} response to query`);
    }

    return { columns: response.columns, rows: response.rows };
  }

  /** Like query, with each row as an object keyed by column name. */
  async queryObjects(sql: string, params?: SqlParams): Promise<Record<string, SqlValue>[]> {
    const { columns, rows } = await this.query(sql, params);

    return rows.map((row) => Object.fromEntries(columns.map((column, i) => [column, row[i] ?? null])));
  }

  /** Empties the database. */
  async reset(): Promise<void> {
    await this.send({ type: "reset" });
  }

  terminate(): void {
    this.#worker.terminate();
    this.#fail(new Error("worker terminated"));
  }
}
