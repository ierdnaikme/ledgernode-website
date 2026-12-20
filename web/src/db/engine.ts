// The SQLite logic of the worker: one in-memory database and a request handler. It uses neither
// `self` nor `postMessage`, so it can be reused and tested without a worker.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";

import { registerLedgerFold } from "./fold";
import { unknownId } from "./protocol";
import type { ErrorResponse, ForeignKeyViolation, LoadStatement, Request, Response, SqlParams, SqlValue } from "./protocol";

export interface Engine {
  /** Handles one message. Never rejects; requests are processed strictly in arrival order. */
  handle(message: unknown): Promise<Response>;
  /** The SQLite version string, once initialised. */
  readonly ready: Promise<string>;
}

function openDatabase(sqlite3: Sqlite3Static): Database {
  // ":memory:" with "c" (create/read-write), no trace flag. There is no other storage.
  const db = new sqlite3.oo1.DB(":memory:", "c");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    if (db.selectValue("PRAGMA foreign_keys") !== 1) {
      throw new Error("PRAGMA foreign_keys did not turn on");
    }
    registerLedgerFold(db);
  } catch (error) {
    db.close();
    throw error;
  }

  return db;
}

export function createEngine(): Engine {
  let state: EngineState | undefined;
  const ready = (async () => {
    const sqlite3 = await sqlite3InitModule();
    state = { sqlite3, db: openDatabase(sqlite3) };

    return sqlite3.version.libVersion;
  })();
  // A failed init is reported to every request; this keeps it from being an unhandled rejection.
  ready.catch(() => undefined);
  let queue: Promise<unknown> = Promise.resolve();

  return {
    ready,
    handle(message) {
      const result = queue.then(async () => {
        await ready;
        if (state === undefined) {
          throw new Error("SQLite is not initialised");
        }

        return dispatch(state, message);
      });
      const response = result.catch((error: unknown) => toErrorResponse(messageId(message), error, state?.sqlite3));
      queue = response;

      return response;
    },
  };
}

function messageId(message: unknown): number {
  const id = typeof message === "object" && message !== null ? (message as { id?: unknown }).id : undefined;

  return typeof id === "number" ? id : unknownId;
}

interface EngineState {
  sqlite3: Sqlite3Static;
  db: Database;
  /** A replacement being built (see `stage` in protocol.ts). While it exists, load and query use it. */
  staged?: Database | undefined;
}

function dispatch(state: EngineState, message: unknown): Response {
  if (typeof message !== "object" || message === null) {
    throw new Error("malformed message: not an object");
  }
  const request = message as Partial<Request> & { id?: unknown; type?: unknown };
  if (typeof request.id !== "number") {
    throw new Error("malformed message: id must be a number");
  }
  const id = request.id;
  switch (request.type) {
    case "load": {
      const { statements } = request;
      if (!Array.isArray(statements) || !statements.every(isLoadStatement)) {
        throw new Error("malformed load: statements must be an array of strings and { sql, rows } items");
      }

      return { id, ok: true, type: "load", changes: load(state.staged ?? state.db, statements as LoadStatement[]) };
    }
    case "query": {
      if (typeof request.sql !== "string") {
        throw new Error("malformed query: sql must be a string");
      }
      const params = request.params;
      if (params !== undefined && (typeof params !== "object" || params === null)) {
        throw new Error("malformed query: params must be an array or an object");
      }
      const { columns, rows } = query(state.staged ?? state.db, request.sql, params);

      return { id, ok: true, type: "query", columns, rows };
    }
    case "stage":
      state.staged?.close();
      state.staged = undefined;
      state.staged = openDatabase(state.sqlite3);

      return { id, ok: true, type: "stage" };
    case "commit": {
      const staged = state.staged;
      if (staged === undefined) {
        throw new Error("commit without stage");
      }
      state.staged = undefined;
      state.db.close();
      state.db = staged;

      return { id, ok: true, type: "commit" };
    }
    case "discard":
      state.staged?.close();
      state.staged = undefined;

      return { id, ok: true, type: "discard" };
    case "reset":
      if (state.staged !== undefined) {
        throw new Error("reset while a staged database exists");
      }
      state.db.close();
      // If reopening fails the old handle is closed: later requests fail until the next reset.
      state.db = openDatabase(state.sqlite3);

      return { id, ok: true, type: "reset" };
    default:
      throw new Error(`unknown request type ${JSON.stringify(request.type)}`);
  }
}

function isLoadStatement(value: unknown): value is LoadStatement {
  if (typeof value === "string") {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { sql, rows } = value as { sql?: unknown; rows?: unknown };

  return typeof sql === "string" && Array.isArray(rows) && rows.every((row) => Array.isArray(row));
}

/** A failure inside `load`, with where it happened. `original` is what SQLite threw, if anything. */
class LoadFailure extends Error {
  readonly original: unknown;
  readonly statementIndex: number | undefined;
  readonly rowIndex: number | undefined;
  readonly foreignKey: ForeignKeyViolation | undefined;
  readonly foreignKeys: readonly ForeignKeyViolation[] | undefined;

  constructor(
    original: unknown,
    where: {
      statementIndex?: number;
      rowIndex?: number;
      foreignKey?: ForeignKeyViolation;
      foreignKeys?: readonly ForeignKeyViolation[];
    },
  ) {
    super(original instanceof Error ? original.message : String(original));
    this.original = original;
    this.statementIndex = where.statementIndex;
    this.rowIndex = where.rowIndex;
    this.foreignKey = where.foreignKey;
    this.foreignKeys = where.foreignKeys;
  }
}

/**
 * Runs the statements in one transaction and returns the rows they changed. Foreign keys are
 * deferred to the end, so a row may reference a row inserted later in the same load; then
 * `PRAGMA foreign_key_check` must come back empty or the whole load is rolled back. Every other
 * constraint is immediate and the failure carries the statement index (and the row index for a
 * row batch).
 */
function load(db: Database, statements: readonly LoadStatement[]): number {
  const before = db.changes(true);
  db.exec("BEGIN IMMEDIATE");
  let statementIndex = 0;
  let rowIndex: number | undefined;
  try {
    db.exec("PRAGMA defer_foreign_keys = ON");
    for (; statementIndex < statements.length; statementIndex++) {
      rowIndex = undefined;
      const statement = statements[statementIndex] as LoadStatement;
      if (typeof statement === "string") {
        db.exec(statement);
        continue;
      }
      const prepared = db.prepare(statement.sql);
      try {
        for (rowIndex = 0; rowIndex < statement.rows.length; rowIndex++) {
          prepared.bind(statement.rows[rowIndex] as SqlValue[]);
          prepared.step();
          prepared.reset(true);
        }
      } finally {
        prepared.finalize();
      }
    }
    statementIndex = -1;
    rowIndex = undefined;
    const violations = foreignKeyViolations(db);
    if (violations[0] !== undefined) {
      throw new LoadFailure(undefined, { foreignKey: violations[0], foreignKeys: violations });
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Nothing to roll back: SQLite already ended the transaction.
    }
    if (error instanceof LoadFailure) {
      throw error;
    }
    throw new LoadFailure(error, {
      ...(statementIndex < 0 ? {} : { statementIndex }),
      ...(rowIndex === undefined ? {} : { rowIndex }),
    });
  }

  return db.changes(true) - before;
}

function foreignKeyViolations(db: Database): ForeignKeyViolation[] {
  const rows: SqlValue[][] = [];
  db.exec({ sql: "PRAGMA foreign_key_check", rowMode: "array", resultRows: rows });

  return rows.map((row) => ({ table: String(row[0]), rowid: Number(row[1]), parent: String(row[2]) }));
}

// oo1 returns an INTEGER column as a number when it is within +/-2^53 and as a bigint beyond (the
// wasm build has bigIntEnabled), so no extra flag is needed. Blobs come back as Uint8Array.
function query(
  db: Database,
  sql: string,
  params: SqlParams | undefined,
): { columns: string[]; rows: SqlValue[][] } {
  const columns: string[] = [];
  const rows: SqlValue[][] = [];
  db.exec({
    sql,
    ...(params === undefined ? {} : { bind: params as never }),
    rowMode: "array",
    resultRows: rows,
    columnNames: columns,
  });

  return { columns, rows };
}

function toErrorResponse(id: number, failure: unknown, sqlite3: Sqlite3Static | undefined): ErrorResponse {
  const load = failure instanceof LoadFailure ? failure : undefined;
  const error = load === undefined ? failure : load.original;
  let message = error instanceof Error ? error.message : String(error);
  const resultCode = (error as { resultCode?: unknown } | null)?.resultCode;
  let code = typeof resultCode === "number" ? sqlite3?.capi.sqlite3_js_rc_str(resultCode) : undefined;
  const foreignKey = load?.foreignKey;
  if (foreignKey !== undefined) {
    message = `FOREIGN KEY constraint failed: row ${foreignKey.rowid} of ${foreignKey.table} references a missing row in ${foreignKey.parent}`;
    code = "SQLITE_CONSTRAINT_FOREIGNKEY";
  }

  return {
    id,
    ok: false,
    error: {
      message,
      ...(code === undefined ? {} : { code }),
      ...(load?.statementIndex === undefined ? {} : { statementIndex: load.statementIndex }),
      ...(load?.rowIndex === undefined ? {} : { rowIndex: load.rowIndex }),
      ...(foreignKey === undefined ? {} : { foreignKey }),
      ...(load?.foreignKeys === undefined ? {} : { foreignKeys: load.foreignKeys }),
    },
  };
}
