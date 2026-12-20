// Messages between the main thread (client.ts) and the worker (worker.ts, engine.ts). This file
// uses no DOM and no WebWorker globals, so both type-check programs can import it.

/** A SQLite value. INTEGER columns come back as `number` within +/-2^53 and as `bigint` beyond. */
export type SqlValue = null | number | bigint | string | Uint8Array;

/** Positional parameters, or named ones whose keys include the prefix: `{ $a: 1 }` for `$a`. */
export type SqlParams = readonly SqlValue[] | Readonly<Record<string, SqlValue>>;

/**
 * One statement prepared once and run for each row of values (positional parameters). The rows of a
 * table that the loader inserts travel this way.
 */
export interface RowBatch {
  readonly sql: string;
  readonly rows: readonly (readonly SqlValue[])[];
}

/** A plain SQL string (may hold several statements), or a statement run once per row. */
export type LoadStatement = string | RowBatch;

export type Request =
  | { readonly id: number; readonly type: "load"; readonly statements: readonly LoadStatement[] }
  | { readonly id: number; readonly type: "query"; readonly sql: string; readonly params?: SqlParams }
  | { readonly id: number; readonly type: "reset" }
  /**
   * Staging builds a replacement database beside the current one. `stage` opens a fresh, empty
   * database and makes it the target of every following `load` and `query`; `commit` closes the
   * old database and makes the staged one current; `discard` closes the staged one and goes back
   * to the old one, which was never touched. The worker serves one message at a time, so nothing
   * else can run between a `stage` and its `commit` or `discard` unless the same caller sends it.
   */
  | { readonly id: number; readonly type: "stage" }
  | { readonly id: number; readonly type: "commit" }
  | { readonly id: number; readonly type: "discard" };

/** A request without its id, which the client assigns. */
export type RequestBody = Request extends infer R ? (R extends Request ? Omit<R, "id"> : never) : never;

export interface LoadResponse {
  readonly id: number;
  readonly ok: true;
  readonly type: "load";
  /** Rows inserted, updated or deleted by the whole batch. */
  readonly changes: number;
}

export interface QueryResponse {
  readonly id: number;
  readonly ok: true;
  readonly type: "query";
  readonly columns: readonly string[];
  /** One array per row, in column order. */
  readonly rows: readonly (readonly SqlValue[])[];
}

export interface ResetResponse {
  readonly id: number;
  readonly ok: true;
  readonly type: "reset";
}

export interface ForeignKeyViolation {
  readonly table: string;
  readonly rowid: number;
  readonly parent: string;
}

export interface ErrorResponse {
  readonly id: number;
  readonly ok: false;
  readonly error: {
    readonly message: string;
    /** SQLite's extended result-code name, such as SQLITE_CONSTRAINT_CHECK, when there is one. */
    readonly code?: string;
    /** For a failed `load`: the index in `statements` of the statement that failed. */
    readonly statementIndex?: number;
    /** For a failed `load` of a row batch: the index of the row in that batch. */
    readonly rowIndex?: number;
    /**
     * For a `load` that failed the deferred foreign-key check at the end: the first violation
     * reported by `PRAGMA foreign_key_check`. `rowid` is the SQLite rowid of the child row; in a table
     * that was empty before the load and filled by row batches it is the 1-based insertion order.
     */
    readonly foreignKey?: ForeignKeyViolation;
    /**
     * Every violation `PRAGMA foreign_key_check` reported, in SQLite's order (which is not the
     * creation order of the tables: a caller that wants "the first" picks by its own order).
     * `foreignKey` is the first of these.
     */
    readonly foreignKeys?: readonly ForeignKeyViolation[];
    /** Structured values for a message that interpolates them (a version pair, say). */
    readonly details?: Readonly<Record<string, string | number>>;
  };
}

/**
 * A message from the worker that is not a response: it has no `ok` field, so the client can tell
 * it apart. `id` is the request it belongs to (progress reports, for example).
 */
export interface Notice {
  readonly id: number;
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface StagingResponse {
  readonly id: number;
  readonly ok: true;
  readonly type: "stage" | "commit" | "discard";
}

export type OkResponse = LoadResponse | QueryResponse | ResetResponse | StagingResponse;
export type Response = OkResponse | ErrorResponse;

/** The id used in an error response to a message that had no usable id. */
export const unknownId = -1;
